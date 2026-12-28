import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Vendas from './Vendas';

const { get, post, list, setPage, printSale } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), list: vi.fn(), setPage: vi.fn(), printSale: vi.fn() }));
const sale = { id: 7, status: 'FINALIZADA', total: '15.00', data: '2026-11-16T12:00:00Z', itens: [], pagamentos: [] };
vi.mock('../../lib/api', () => ({ default: { get, post } }));
vi.mock('../../lib/impressaoVenda', () => ({ imprimirVenda: printSale }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../hooks/usePaginatedList', () => ({ usePaginatedList: list }));

describe('Histórico único e emissão nos detalhes', () => {
  beforeEach(() => {
    post.mockReset(); get.mockReset();
    list.mockReset(); setPage.mockReset();
    printSale.mockReset(); printSale.mockResolvedValue(undefined);
    list.mockReturnValue({ items: [sale], isLoading: false, page: 1, setPage, totalPages: 1, isMobile: false });
    get.mockImplementation(async (url: string) => /^\/vendas\/\d+\/$/.test(url)
      ? { data: { ...sale, id: Number(url.split('/')[2]) } } : url.includes('vendas-elegiveis')
      ? { data: { count: 1, results: [{ id: 7 }] } }
      : { data: { total: { quantidade: 51, valor: '765.00' } } });
    post.mockResolvedValue({ data: { status: 'AUTORIZADA' } });
  });
  afterEach(cleanup);

  it('mostra total do servidor e emite somente pelos detalhes após confirmar', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><Vendas /></MemoryRouter></QueryClientProvider>);
    expect(screen.queryByText('Vendas prontas para emitir')).not.toBeInTheDocument();
    expect(await screen.findByText('51 registro(s)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Emitir NFC-e' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Detalhes' }));
    await user.click(await screen.findByRole('button', { name: 'Emitir NFC-e' }));
    expect(post).not.toHaveBeenCalled();
    const confirmation = screen.getByRole('dialog', { name: 'Confirmar emissão de nota fiscal' });
    await user.click(within(confirmation).getByRole('button', { name: 'Emitir nota' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/documentos/emitir/', { venda: 7, tipo: 'NFCE', canal: 'PDV' });
  });

  it('abre a venda vinculada fora da página visível e leva às notas dessa venda', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Location() { const location = useLocation(); return <output>{location.pathname}{location.search}</output>; }
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/vendas?venda=99']}><Vendas /><Location /></MemoryRouter></QueryClientProvider>);
    const modal = await screen.findByRole('dialog', { name: 'Venda #99' });
    expect(get).toHaveBeenCalledWith('/vendas/99/');
    await user.click(within(modal).getByRole('button', { name: 'Ver notas fiscais da venda' }));
    expect(screen.getByText('/fiscal?venda=99')).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('aplica os mesmos filtros à lista e aos totalizadores e permite limpar tudo', async () => {
    get.mockImplementation(async (_url: string, config?: { params?: { status?: string } }) => ({
      data: { total: config?.params?.status ? { quantidade: 2, valor: '30.00' } : { quantidade: 51, valor: '765.00' } },
    }));
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><Vendas /></MemoryRouter></QueryClientProvider>);
    expect(await screen.findByText('51 registro(s)')).toBeInTheDocument();
    const ano = new Date().getFullYear();
    const mesAtual = String(new Date().getMonth() + 1);
    expect(screen.getByLabelText('Mês')).toHaveValue(mesAtual);
    expect(get).toHaveBeenCalledWith('/vendas/totalizadores/', { params: expect.objectContaining({ data_inicio: `${ano}-${mesAtual.padStart(2, '0')}-01` }) });
    expect(screen.getByRole('button', { name: 'Limpar filtros' })).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Mês'), 'Todos os meses');
    expect(screen.getByLabelText('Ano')).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Mês'), 'Novembro');
    await user.selectOptions(screen.getByLabelText('Ano'), String(ano - 1));
    await user.selectOptions(screen.getByLabelText('Nota fiscal'), 'Sem NFC-e');
    await user.selectOptions(screen.getByLabelText('Status da venda'), 'CANCELADA');
    await user.type(screen.getByLabelText('Cliente ou número da venda'), 'Ana');
    const filters = { q: 'Ana', status: 'CANCELADA', data_inicio: `${ano - 1}-11-01`, data_fim: `${ano - 1}-11-30`, sem_nfce: true };
    await waitFor(() => expect(get).toHaveBeenCalledWith('/vendas/totalizadores/', { params: filters }));
    expect(await within(screen.getByRole('region', { name: 'Totalizadores' })).findByText('2 registro(s)')).toBeInTheDocument();
    const fetchPage = list.mock.lastCall![1];
    await fetchPage(2);
    expect(get).toHaveBeenCalledWith('/vendas/', { params: { ...filters, page: 2 } });
    await user.click(screen.getByRole('button', { name: 'Limpar filtros' }));
    expect(await screen.findByText('51 registro(s)')).toBeInTheDocument();
    expect(screen.getByLabelText('Cliente ou número da venda')).toHaveValue('');
    expect(screen.getByLabelText('Mês')).toHaveValue(mesAtual);
    expect(screen.getByLabelText('Ano')).toHaveValue(String(ano));
    expect(screen.getByLabelText('Nota fiscal')).toHaveValue('');
    expect(screen.getByLabelText('Status da venda')).toHaveValue('');
    expect(setPage).toHaveBeenCalledWith(1);
  });

  it('transmite pela tabela somente as vendas sem nota e atualiza a lista', async () => {
    list.mockReturnValue({ items: [{ ...sale, pode_emitir_nfce: true }, { ...sale, id: 8, pode_emitir_nfce: false }], isLoading: false, page: 1, setPage, totalPages: 1, isMobile: false });
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(<QueryClientProvider client={client}><MemoryRouter><Vendas /></MemoryRouter></QueryClientProvider>);
    await user.click(screen.getByRole('button', { name: 'Transmitir NFC-e' }));
    expect(post).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Emitir nota' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/documentos/emitir/', { venda: 7, tipo: 'NFCE', canal: 'PDV' });
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['vendas'] }));
  });

  it('usa a seleção automática do documento ao reimprimir uma venda', async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/vendas?venda=7']}><Vendas /></MemoryRouter></QueryClientProvider>);
    await user.click(await screen.findByRole('button', { name: 'Reimprimir' }));
    expect(printSale).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ numero: 7, total: 15 }));
  });
});
