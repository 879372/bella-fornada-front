import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { keepPreviousData, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fiscal from './Fiscal';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get, post } }));
vi.mock('../../store/authStore', () => ({ useAuthStore: () => ({ papel: 'ADMIN' }) }));

const document = {
  id: 'nota-1', venda_numero: 7, tipo: 'NFCE', tipo_display: 'NFC-e', status: 'REJEITADA',
  status_display: 'Rejeitada', ambiente: 'producao', numero: '123', serie: '1',
  pode_inutilizar: true, pode_cancelar: false, created_at: '2026-11-16T12:00:00Z',
};

function mount(path = '/fiscal', client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300000, placeholderData: keepPreviousData }, mutations: { retry: false } } })) {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><Fiscal /></MemoryRouter></QueryClientProvider>);
}

describe('Confirmações fiscais', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    get.mockReset(); post.mockReset();
    get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/configuracao/') return { data: { ambiente: 'producao', serie_nfce: '1', email_contador: 'contador@example.com', email_remetente: 'fiscal@kaibez.com.br', resend_configurado: true } };
      if (url === '/fiscal/documentos/') return { data: { count: 1, results: [document] } };
      if (url === '/fiscal/documentos/totalizadores/') return { data: { ambiente: 'producao', transmitidas: { quantidade: 2, valor: '30.00' }, pendentes: { quantidade: 1, valor: '15.00' } } };
      if (url === '/fiscal/monitor/') return { data: { certificado: { mensagem: 'Válido' }, resumo: {}, alertas: [
        ...['RESULTADO_INDEFINIDO', 'DOCUMENTO_REJEITADO', 'ERRO_FISCAL', 'VENDAS_SEM_DOCUMENTO', 'CONTINGENCIA_NAO_SUPORTADA'].map(codigo => ({ codigo, titulo: `Aviso removido ${codigo}`, descricao: 'Descrição removida', nivel: 'AVISO', quantidade: 1 })),
        { codigo: 'CERTIFICADO_INVALIDO', titulo: 'Certificado A1 indisponível', descricao: 'Confira o certificado.', nivel: 'ERRO', quantidade: 1 },
      ] } };
      return { data: [] };
    });
    post.mockResolvedValue({ data: { status: 'INUTILIZADA', numero_inicial: 123, numero_final: 123 } });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('permite solicitar cancelamento após o prazo e informa que depende da SEFAZ', async () => {
    const originalGet = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/documentos/') return { data: { count: 1, results: [{
        ...document, status: 'AUTORIZADA', status_display: 'Autorizada',
        pode_cancelar: true, pode_inutilizar: false,
        motivo_cancelamento: 'O prazo normal expirou. A solicitação será enviada à Geranet e depende de aceitação da SEFAZ.',
      }] } };
      return originalGet(url);
    });
    post.mockResolvedValue({ data: { status: 'CANCELADA' } });
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Cancelar' }));
    const modal = screen.getByRole('dialog', { name: 'Cancelar nota fiscal' });
    expect(modal).toHaveTextContent('depende de aceitação da SEFAZ');
    expect(modal).toHaveTextContent('só será marcada como cancelada após confirmação');
    expect(post).not.toHaveBeenCalled();
    await user.type(within(modal).getByLabelText(/Justificativa/), 'Destinatário não identificado na emissão.');
    await user.click(within(modal).getByRole('button', { name: 'Cancelar nota' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/documentos/nota-1/cancelar/', {
      justificativa: 'Destinatário não identificado na emissão.',
    });
  });

  it('abre a confirmação individual sem transmitir; cancelar preserva a nota', async () => {
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Inutilizar' }));
    const modal = screen.getByRole('dialog', { name: 'Confirmar inutilização' });
    expect(modal).toHaveTextContent('números 123 até 123');
    expect(modal).toHaveTextContent('PRODUÇÃO');
    expect(post).not.toHaveBeenCalled();
    await user.click(within(modal).getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('exige justificativa válida e transmite apenas a numeração confirmada', async () => {
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Inutilizar' }));
    const modal = screen.getByRole('dialog', { name: 'Confirmar inutilização' });
    const reason = within(modal).getByLabelText(/Justificativa/);
    await user.clear(reason);
    expect(within(modal).getByRole('button', { name: 'Confirmar inutilização' })).toBeDisabled();
    await user.type(reason, 'Numeração rejeitada não utilizada.');
    await user.click(within(modal).getByRole('button', { name: 'Confirmar inutilização' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/inutilizacoes/', {
      tipo: 'NFCE', serie: '1', ano: 2026, numero_inicial: 123, numero_final: 123,
      justificativa: 'Numeração rejeitada não utilizada.',
    });
  });

  it.each([
    ['100', 'DigestValue do documento não confere.'],
    ['', 'Erro HTTP: 503 Service Unavailable'],
  ])('permite solicitar inutilização em produção sem reenviar a rejeitada (%s)', async (code, message) => {
    const originalGet = get.getMockImplementation()!;
    get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/configuracao/') return { data: { ambiente: 'producao' } };
      if (url === '/fiscal/documentos/') return { data: { count: 1, results: [{ ...document, ambiente: 'producao', codigo_status: code, mensagem_sefaz: message, pode_inutilizar: true }] } };
      return originalGet(url);
    });
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Inutilizar' }));
    const modal = screen.getByRole('dialog', { name: 'Confirmar inutilização' });
    expect(modal).toHaveTextContent('não reenvia a nota');
    expect(post).not.toHaveBeenCalled();
    await user.click(within(modal).getByRole('button', { name: 'Confirmar inutilização' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/inutilizacoes/', expect.objectContaining({ numero_inicial: 123, numero_final: 123 }));
  });

  it('reenvio também aguarda confirmação no modal', async () => {
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Resolver e reenviar' }));
    expect(post).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reenviar documento' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/documentos/emitir/', { venda: 7, tipo: 'NFCE', canal: 'PDV' });
  });

  it('filtra por status no servidor, preserva a venda e volta à primeira página', async () => {
    const user = userEvent.setup(); mount('/fiscal?venda=7&pagina=2');
    expect(await screen.findByRole('link', { name: 'Ver venda #7' })).toHaveAttribute('href', '/vendas?venda=7');
    expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 2, venda: '7', status: undefined, q: undefined } });
    await user.selectOptions(screen.getByLabelText('Status do documento'), 'REJEITADA');
    expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 1, venda: '7', status: 'REJEITADA', q: undefined } });
    await user.selectOptions(screen.getByLabelText('Status do documento'), '');
    expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 1, venda: '7', status: undefined, q: undefined } });
  });

  it('remove os cinco avisos solicitados e preserva informações do certificado', async () => {
    mount();
    expect(await screen.findByText('Certificado A1 indisponível')).toBeInTheDocument();
    expect(screen.queryByText(/Aviso removido/)).not.toBeInTheDocument();
    expect(screen.queryByText('Descrição removida')).not.toBeInTheDocument();
  });
  it('busca pelo número ou pela chave preservando status e venda, na primeira página', async () => {
    mount('/fiscal?venda=7&status=REJEITADA&pagina=2');
    const search = screen.getByLabelText('Buscar nota fiscal');
    fireEvent.change(search, { target: { value: '14056' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 1, venda: '7', status: 'REJEITADA', q: '14056' } }));
    const key = '9'.repeat(44);
    fireEvent.change(search, { target: { value: key } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 1, venda: '7', status: 'REJEITADA', q: key } }));
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: { data_inicio: '2026-12-01', data_fim: '2026-12-31', page: 1, venda: '7', status: 'REJEITADA', q: undefined } }));
  });

  it('abre a opção de envio ao contador com o e-mail configurado, sem envio automático', async () => {
    const user = userEvent.setup(); mount();
    const button = await screen.findByRole('button', { name: 'Enviar XMLs ao contador' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    expect(screen.getByRole('dialog', { name: 'Enviar XMLs ao contador' })).toBeInTheDocument();
    expect(screen.getByLabelText('E-mail do contador')).toHaveValue('contador@example.com');
    expect(post).not.toHaveBeenCalled();
  });


  it('abre no mês atual, sem campos de datas, e aplica o mês aos totais', async () => {
    mount();
    expect(screen.getByLabelText('Mês das notas')).toHaveValue('2026-12');
    expect(screen.queryByLabelText('Data inicial')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Data final')).not.toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/totalizadores/', {
      params: { data_inicio: '2026-12-01', data_fim: '2026-12-31' },
    }));
  });

  it('troca o mês sem desabilitar os totais e preserva os filtros apenas na lista', async () => {
    mount('/fiscal?venda=7&status=REJEITADA&pagina=2');
    fireEvent.change(screen.getByLabelText('Mês das notas'), { target: { value: '2024-02' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/', { params: {
      venda: '7', status: 'REJEITADA', q: undefined, page: 1, data_inicio: '2024-02-01', data_fim: '2024-02-29',
    } }));
    expect(get).toHaveBeenCalledWith('/fiscal/documentos/totalizadores/', { params: { data_inicio: '2024-02-01', data_fim: '2024-02-29' } });
    expect(get).toHaveBeenCalledWith('/fiscal/monitor/', { params: { data_inicio: '2024-02-01', data_fim: '2024-02-29' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mês atual' }));
    await waitFor(() => expect(screen.getByLabelText('Mês das notas')).toHaveValue('2026-12'));
  });

  it('restaura o mês da URL ao abrir a página e ignora datas antigas invertidas', async () => {
    mount('/fiscal?mes=2026-11&data_inicio=2026-10-20&data_fim=2026-10-01');
    expect(screen.getByLabelText('Mês das notas')).toHaveValue('2026-11');
    await waitFor(() => expect(get).toHaveBeenCalledWith('/fiscal/documentos/totalizadores/', { params: { data_inicio: '2026-11-01', data_fim: '2026-11-30' } }));
  });

  it('atualiza os valores exibidos ao trocar de mês, voltar ao anterior e reabrir a página com cache recente', async () => {
    const original = get.getMockImplementation()!;
    let amount = '30.00';
    get.mockImplementation(async (url: string, options?: { params?: { data_inicio?: string } }) => {
      if (url === '/fiscal/documentos/totalizadores/') return { data: {
        ambiente: 'producao', transmitidas: { quantidade: 1, valor: options?.params?.data_inicio === '2026-11-01' ? '10.00' : amount }, pendentes: { quantidade: 0, valor: '0.00' },
      } };
      return original(url, options);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 300000, placeholderData: keepPreviousData } } });
    mount('/fiscal?mes=2026-12', client);
    const totals = () => within(screen.getByRole('region', { name: 'Totalizadores' }));
    await waitFor(() => expect(totals().getByText(/30,00/)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Mês das notas'), { target: { value: '2026-11' } });
    await waitFor(() => expect(totals().getByText(/10,00/)).toBeInTheDocument());
    amount = '40.00';
    fireEvent.change(screen.getByLabelText('Mês das notas'), { target: { value: '2026-12' } });
    await waitFor(() => expect(totals().getByText(/40,00/)).toBeInTheDocument());
    cleanup();
    amount = '50.00';
    mount('/fiscal?mes=2026-12', client);
    await waitFor(() => expect(totals().getByText(/50,00/)).toBeInTheDocument());
  });

  it('permite reprocessar uma nota com erro de comunicação preservando a referência original', async () => {
    get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/configuracao/') return { data: { ambiente: 'producao' } };
      if (url === '/fiscal/monitor/') return { data: { certificado: { mensagem: 'Válido' }, resumo: {}, alertas: [] } };
      if (url === '/fiscal/documentos/') return { data: { count: 1, results: [{ ...document, numero: '14166', status: 'ERRO', status_display: 'Erro', mensagem_sefaz: 'Falha na comunicação com a Geranet.', referencia: 'venda:original:nfce', pode_inutilizar: false }] } };
      return { data: [] };
    });
    const user = userEvent.setup(); mount();
    await user.click(await screen.findByRole('button', { name: 'Reprocessar' }));
    expect(post).not.toHaveBeenCalled();
    const modal = screen.getByRole('dialog');
    expect(modal).toHaveTextContent('14166');
    expect(modal).toHaveTextContent('mesmo número, série e referência');
    expect(screen.queryByRole('button', { name: 'Inutilizar' })).not.toBeInTheDocument();
    await user.click(within(modal).getByRole('button', { name: 'Reenviar documento' }));
    expect(post).toHaveBeenCalledExactlyOnceWith('/fiscal/documentos/emitir/', {
      venda: 7, tipo: 'NFCE', canal: 'PDV', referencia: 'venda:original:nfce',
    });
  });

  it('mostra a numeração inutilizada sem oferecer reenvio ou inutilização', async () => {
    const original = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, ...args: unknown[]) => {
      if (url === '/fiscal/documentos/') return { data: { count: 1, results: [{ ...document, status: 'INUTILIZADA', status_display: 'Numeração inutilizada', pode_inutilizar: false }] } };
      return original(url, ...args);
    });
    mount();
    expect(await screen.findByText('Numeração inutilizada', { selector: '.badge' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Inutilizar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolver e reenviar' })).not.toBeInTheDocument();
  });

});
