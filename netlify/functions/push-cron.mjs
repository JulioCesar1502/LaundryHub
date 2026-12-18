// A cada 3 minutos: avisa quem teve o ciclo terminado, a vez na fila ou o aviso de 5 min.
import { runCheck } from "../lib/push.mjs";

export default async () => {
    try {
        console.log("push-cron", JSON.stringify(await runCheck()));
    } catch (err) {
        console.error("push-cron failed", err);
    }
};

export const config = { schedule: "*/3 * * * *" };
