import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHANGELOG } from './changelog';

interface Deployed {
  deployedAt?: string;
  commits?: { backend?: string; shop?: string; admin?: string };
}

// The API runs from the backend folder (PM2 cwd, npm scripts); deploy.sh writes release.json there.
const read = (file: string): unknown => {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed names in the app folder
    return JSON.parse(readFileSync(join(process.cwd(), file), 'utf8'));
  } catch {
    return null;
  }
};

const deployed = read('release.json') as Deployed | null;
const startedAt = new Date().toISOString();

export const VERSION = (read('package.json') as { version?: string } | null)?.version ?? '0.0.0';

/** What is live: version, when deploy.sh put it there (else when this process started) and each repo's commit. */
export const release = () => ({
  version: VERSION,
  deployedAt: deployed?.deployedAt ?? startedAt,
  commits: { backend: deployed?.commits?.backend ?? null, shop: deployed?.commits?.shop ?? null, admin: deployed?.commits?.admin ?? null },
});

export const ADMIN_UPDATE = { title: 'Admin update', item: 'The MedBox24 team updated its admin tools. Nothing changes in your app.' };

/** For the shop app, newest first: what a shop would notice; the team's own work only as one plain "Admin update". */
export const shopNotes = () =>
  CHANGELOG.filter((n) => n.shop.length || n.admin.length).map((n) =>
    n.shop.length ? { version: n.version, date: n.date, title: n.shopTitle ?? n.title, items: n.shop } : { version: n.version, date: n.date, title: ADMIN_UPDATE.title, items: [ADMIN_UPDATE.item] },
  );
