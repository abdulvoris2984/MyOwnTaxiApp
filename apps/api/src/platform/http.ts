import Fastify, { LogController } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import type { Logger } from "pino";
import { newId } from "./ids";

/** Допустимый входящий x-request-id: короткая строка из безопасных символов. Иначе генерируем свой. */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * HTTP-сервер Fastify с Zod в роли схем: одна и та же схема из @taxi/contracts
 * проверяет вход, фильтрует выход (лишние поля не утекут клиенту) и рисует документацию /docs.
 */
export function createHttpApp(log: Logger) {
  const app = Fastify({
    loggerInstance: log,
    // requestIdHeader: false — id из заголовка берём сами в genReqId, с проверкой формата
    // (метка в логах по умолчанию и так «reqId»)
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && REQUEST_ID_RE.test(incoming) ? incoming : newId();
    },
    // Проверки здоровья и CORS-предзапросы (OPTIONS) приходят каждые несколько секунд —
    // не пишем их в лог, иначе за шумом не видно настоящих запросов
    logController: new LogController({
      disableRequestLogging: (request) => request.method === "OPTIONS" || request.url.startsWith("/health"),
    }),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // requestId возвращается клиенту в каждом ответе — по нему ищется строка в логах сервера
  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  return app;
}

export type App = ReturnType<typeof createHttpApp>;
