import { Config } from "./config/Config.js";
import { CanalWhatsAppBaileys } from "./canais/whatsapp-baileys/CanalWhatsAppBaileys.js";
import { PoliticaDeReconexao } from "./canais/whatsapp-baileys/PoliticaDeReconexao.js";
import type { CanalMensagens } from "./nucleo/CanalMensagens.js";
import { RitmoDeDigitacao } from "./canais/RitmoDeDigitacao.js";
import { Atendimento } from "./nucleo/Atendimento.js";
import { Chatbot, LIMITE_TENTATIVAS_PADRAO } from "./nucleo/entidades/Chatbot.js";
import { LimitadorDeTaxa } from "./nucleo/LimitadorDeTaxa.js";
import { Menu } from "./nucleo/Menu.js";
import { topicosDoMenu } from "./nucleo/Topicos.js";
import { BancoDeDados } from "./repositorios/BancoDeDados.js";
import { ClienteRepositorio } from "./repositorios/ClienteRepositorio.js";
import { ConversaRepositorio } from "./repositorios/ConversaRepositorio.js";
import { MensagemRepositorio } from "./repositorios/MensagemRepositorio.js";
import { EventoRepositorio } from "./repositorios/EventoRepositorio.js";
import type { ClassificadorDeIntencao } from "./nucleo/ClassificadorDeIntencao.js";
import { ClassificadorGemini } from "./ia/ClassificadorGemini.js";
import { ServidorHttp } from "./http/ServidorHttp.js";
import { ContextoMenuRepositorio } from "./repositorios/ContextoMenuRepositorio.js";
import { ServicoContratadoRepositorio } from "./repositorios/ServicoContratadoRepositorio.js";
import { RespostaDeServicoContratado } from "./nucleo/RespostaDeServicoContratado.js";
// Da sua branch (gerador de respostas):
import type { GeradorDeResposta } from "./nucleo/GeradorDeResposta.js";
import { carregarManual } from "./ia/CarregadorDeManual.js";
import { GeradorGemini } from "./ia/GeradorGemini.js";
// Da main (fila de atendimento):
import { RepositorioDeFilaPg } from "./repositorios/RepositorioDeFilaPg.js";
import { AtendenteRepositorio } from "./repositorios/AtendenteRepositorio.js";
import { ServicoDeFila } from "./nucleo/ServicoDeFila.js";
import { FluxoDoOperador, lerVinculosOperadoresWhatsApp } from "./nucleo/FluxoDoOperador.js";
import { AutenticadorDeOperador } from "./http/AutenticadorDeOperador.js";
// História 3.3 (relatório do gestor e nota de satisfação):
import { FluxoDoGestor, lerGestores } from "./nucleo/FluxoDoGestor.js";
import type { EnviadorDeEmail } from "./nucleo/EnviadorDeEmail.js";
import { PesquisaDeSatisfacao } from "./nucleo/PesquisaDeSatisfacao.js";
import { EnviadorDeEmailNoConsole, EnviadorDeEmailSmtp } from "./email/EnviadorDeEmailSmtp.js";
import { AvaliacaoRepositorio } from "./repositorios/AvaliacaoRepositorio.js";
import { RelatorioRepositorio } from "./repositorios/RelatorioRepositorio.js";

const UM_MINUTO_MS = 60_000;

/**
 * Ponto de montagem (composition root): o ÚNICO arquivo que cria as classes do sistema e
 * escolhe as implementações concretas. Todo o resto recebe dependências pelo construtor.
 * (Cada adaptador ainda cria o cliente da própria biblioteca, como o pg.Pool e o GoogleGenAI.)
 */
async function main(): Promise<void> {
  const config = Config.carregar();
  const autenticador = new AutenticadorDeOperador(config.operadoresHttpJson);

  const banco = new BancoDeDados(config.databaseUrl);
  if (!(await banco.verificar())) {
    throw new Error("Postgres não respondeu. Rodou `npm run db:up`? DATABASE_URL está certa?");
  }
  try {
    await banco.pool.query(`SELECT t.id, c.criado_em FROM tickets t
      JOIN conversas c ON c.id = t.conversa_id LIMIT 0`);
    await banco.pool.query("SELECT ticket_id, nota, situacao FROM avaliacoes LIMIT 0");
  } catch {
    throw new Error("Estrutura da fila indisponível. Execute `npm run db:migrate` e confira o acesso ao banco.");
  }

  // Migrar para a Cloud API oficial = trocar esta linha por outra implementação de CanalMensagens.
  const ritmo = new RitmoDeDigitacao(config.digitandoMinimoMs, config.digitandoMaximoMs);
  const canal: CanalMensagens = new CanalWhatsAppBaileys(config.pastaSessaoWhatsApp, ritmo, new PoliticaDeReconexao());

  // Sem chave: o bot continua funcionando, só que sempre responde com o menu.
  const classificador: ClassificadorDeIntencao | null = config.geminiApiKey
      ? new ClassificadorGemini(config.geminiApiKey, config.geminiModelo, config.geminiTimeoutMs)
      : null;
  console.log(
      classificador
          ? `[app] IA ativa: ${classificador.nome} (confiança mínima ${config.iaConfiancaMinima})`
          : "[app] GEMINI_API_KEY vazia: rodando sem IA, só com o menu"
  );

  // Gerador de respostas (opção "Outra dúvida"): precisa da chave do Gemini E do arquivo do manual.
  // Sem um dos dois, fica desligado e o bot segue só com menu e classificação.
  let gerador: GeradorDeResposta | null = null;
  if (config.geminiApiKey) {
    try {
      const manual = carregarManual(config.manualCaminho);
      gerador = new GeradorGemini(config.geminiApiKey, config.geradorModelo, config.geradorTimeoutMs, manual);
      console.log(`[app] gerador de respostas ativo: ${gerador.nome} (manual com ${manual.length} caracteres)`);
    } catch (erro) {
      console.warn("[app] gerador de respostas desligado:", erro instanceof Error ? erro.message : erro);
    }
  } else {
    console.log("[app] sem GEMINI_API_KEY: gerador de respostas desligado");
  }

  await new AtendenteRepositorio(banco.pool).cadastrar(autenticador.listarAtendentes());
  const fila = new ServicoDeFila(new RepositorioDeFilaPg(banco.pool));
  // História 3.3: nota de satisfação pedida no encerramento; a média entra no relatório do gestor.
  const avaliacoes = new AvaliacaoRepositorio(banco.pool);
  const fluxoDoOperador = new FluxoDoOperador(canal, fila, autenticador.listarAtendentes(),
      lerVinculosOperadoresWhatsApp(config.operadoresWhatsappJson), undefined,
      new PesquisaDeSatisfacao(canal, avaliacoes));

  // História 3.3: relatório do gestor, liberado por código de uso único enviado ao e-mail cadastrado.
  const gestores = lerGestores(config.gestoresJson);
  let fluxoDoGestor: FluxoDoGestor | null = null;
  if (gestores.length > 0 && config.emailModo !== "desligado") {
    const email: EnviadorDeEmail = config.emailModo === "smtp"
        ? new EnviadorDeEmailSmtp({
          host: config.smtpHost!,
          porta: config.smtpPorta,
          seguro: config.smtpSeguro,
          usuario: config.smtpUsuario,
          senha: config.smtpSenha,
          remetente: config.emailRemetente,
        })
        : new EnviadorDeEmailNoConsole();
    fluxoDoGestor = new FluxoDoGestor(canal, email, new RelatorioRepositorio(banco.pool, config.fusoHorario), gestores,
        { fusoHorario: config.fusoHorario });
    console.log(`[app] relatório do gestor ativo para ${gestores.length} gestor(es), e-mail via ${email.nome}`);
    if (email.nome === "console") console.warn("[app] EMAIL_MODO=console: os códigos aparecem no log. Use só em desenvolvimento.");
  } else if (gestores.length > 0) {
    console.warn("[app] GESTORES_JSON preenchido, mas sem SMTP_HOST (nem EMAIL_MODO=console): relatório do gestor desligado");
  }

  // O mesmo menu é usado pelo atendimento e pela resposta "sem serviço cadastrado" (história 1.3).
  const menu = new Menu(topicosDoMenu());
  const atendimento = new Atendimento(
      canal,
      new ClienteRepositorio(banco.pool),
      new ConversaRepositorio(banco.pool),
      new MensagemRepositorio(banco.pool),
      new EventoRepositorio(banco.pool),
      new ContextoMenuRepositorio(banco.pool),
      classificador,
      menu,
      {
        confiancaMinima: config.iaConfiancaMinima,
        // Avisos ("instabilidade", "muitas mensagens"): no máximo 1 por minuto para cada remetente.
        avisosDeInstabilidade: new LimitadorDeTaxa(1, UM_MINUTO_MS),
        avisosDeExcesso: new LimitadorDeTaxa(1, UM_MINUTO_MS),
        // 0 = sem limite de mensagens por remetente.
        limiteDeMensagens:
            config.limiteMensagensPorMinuto > 0 ? new LimitadorDeTaxa(config.limiteMensagensPorMinuto, UM_MINUTO_MS) : null,
        // História 2.1: antes do ticket, pergunta uma única vez a empresa de quem ainda não informou.
        perguntarEmpresa: true,
        avaliacoes,
      },
      fila,
      gerador,
      new RespostaDeServicoContratado(new ServicoContratadoRepositorio(banco.pool), menu),
      // Regra de transbordo: o Chatbot determina o limite de falhas seguidas.
      new Chatbot("wxn", "Assistente WXN", "simples e cordial", LIMITE_TENTATIVAS_PADRAO, true)
  );
  console.log(
      config.limiteMensagensPorMinuto > 0
          ? `[app] limite de ${config.limiteMensagensPorMinuto} mensagens por minuto para cada remetente`
          : "[app] sem limite de mensagens por remetente"
  );

  const http = new ServidorHttp(config.porta, config.httpHost, canal, banco, classificador !== null, fila, autenticador);
  await http.iniciar(); // porta ocupada = erro claro AQUI, antes de conectar o WhatsApp
  await canal.iniciar(async (mensagem) => {
    // O gestor vem antes: ele só intercepta pedido de relatório e código; o resto segue adiante.
    if (fluxoDoGestor && await fluxoDoGestor.processarSeGestor(mensagem)) return;
    const tratadoComoOperador = await fluxoDoOperador.processarSeOperador(mensagem);
    if (mensagem.texto.trim().toLocaleLowerCase("pt-BR") === "fila") {
      console.info("[roteamento]", {
        pid: process.pid,
        destino: tratadoComoOperador ? "operador" : "cliente",
      });
    }
    if (tratadoComoOperador) return;
    await atendimento.processar(mensagem);
  });

  // Desligamento limpo (Ctrl+C, restart do pm2/systemd): fecha o WhatsApp
  // sem deslogar e devolve as conexões do banco.
  const encerrar = async (sinal: string) => {
    console.log(`\n[app] ${sinal} recebido, encerrando...`);
    await canal.encerrar();
    await http.encerrar();
    await banco.encerrar();
    process.exit(0);
  };
  process.once("SIGINT", () => void encerrar("SIGINT"));
  process.once("SIGTERM", () => void encerrar("SIGTERM"));
}

main().catch((erro: unknown) => {
  console.error("[app] falha ao iniciar:", erro instanceof Error ? erro.message : erro);
  process.exitCode = 1;
});
