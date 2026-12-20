import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { unauthorized } from '../../lib/errors';
import { verifyApiKey } from './service';

/** Endpoints an API client (a key made on the API integrations page) may call. */
export const integrationApiRoutes = secureRouter('/integrations');

const keyFrom = (h: (n: string) => string | undefined) => h('x-api-key') ?? (h('authorization')?.startsWith('Bearer mfy_') ? h('authorization')!.slice(7) : undefined);

/** Lets a connected system check that its key works. Answers with the key's name and permissions only. */
integrationApiRoutes.get('/ping', 'public', asyncHandler(async (req, res) => {
  const client = await verifyApiKey(keyFrom((n) => req.get(n)));
  if (!client) throw unauthorized('That API key is not valid, or it has been revoked.');
  res.json({ ok: true, name: client.name, scopes: client.scopes });
}));
