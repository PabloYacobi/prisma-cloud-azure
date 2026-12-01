// Single entry point, one container image for the jobs and the API (like prime.ts --step):
//   node dist/cli.js ingest | pass | on-demand | api | migrate | step <name>
// `on-demand` drains the Postgres queue for local dev; on Azure that work is
// done by the Azure Function in src/functions/ (deployed as a zip, not this image).
import { closeDb, migrate } from './lib/db.js';
import { log, setLogContext } from './lib/log.js';
import { config } from './lib/config.js';
import { ingestJob } from './jobs/ingest.js';
import { passJob } from './jobs/pass.js';
import { onDemandJob } from './jobs/onDemand.js';
import { startServer } from './api/server.js';
import { runFetch } from './steps/fetch.js';
import { runOgImages } from './steps/ogImages.js';
import { runEmbed } from './steps/embed.js';
import { runCluster } from './steps/cluster.js';
import { runPublish } from './steps/publish.js';
import { runBreaking } from './steps/breaking.js';

const [cmd, arg] = process.argv.slice(2);
setLogContext({ host: config.host });

async function main(): Promise<number> {
  await migrate();
  switch (cmd) {
    case 'migrate': return 0;
    case 'ingest': return (await ingestJob()) ? 0 : 1;
    case 'pass': return (await passJob()) ? 0 : 1;
    case 'on-demand': return (await onDemandJob()) ? 0 : 1;
    case 'api': startServer(); return -1; // keep running
    case 'step': {
      const steps: Record<string, () => Promise<unknown>> = {
        fetch: runFetch, 'og-images': runOgImages, embed: runEmbed, cluster: runCluster, publish: runPublish, breaking: runBreaking,
      };
      if (!steps[arg]) throw new Error(`unknown step ${arg}`);
      log('info', 'step result', { step: arg, result: await steps[arg]() });
      return 0;
    }
    default:
      console.error('usage: cli.js ingest|pass|on-demand|api|migrate|step <fetch|og-images|embed|cluster|publish|breaking>');
      return 2;
  }
}

main().then(async code => {
  if (code >= 0) { await closeDb(); process.exit(code); }
}).catch(async e => {
  log('error', 'fatal', { error: e instanceof Error ? e.stack : String(e) });
  await closeDb().catch(() => {});
  process.exit(1);
});
