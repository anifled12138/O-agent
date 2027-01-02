import { DatabaseSync } from 'node:sqlite';
import { ProvidersStore, providerApiKey } from '../../apps/server/dist/store-providers.js';
import { createModelClient, loadOrCreateMasterSecret, SecretVault } from '@harness/provider';
import assert from 'node:assert/strict';
import {join} from 'node:path';
assert(process.argv.includes('--qq'), 'Explicit --qq required. Uses paid requests.');
const root = join(process.env.APPDATA, '@harness/desktop/data');
const db = new DatabaseSync(join(root,'harness.db'), {readOnly:true});
const qq = new ProvidersStore(db).listProviders().find(p=>p.name.toLowerCase()==='qq');
db.close();
const model = qq.models.find(m=>m.id==='deepseek-v4.1-flash-1017' && m.enabled);
assert(model);
const {masterSecret,fallbackSecrets}=loadOrCreateMasterSecret(root,process.env.HARNESS_MASTER_SECRET);
export const client=createModelClient({...qq, model:model.id, contextWindow:model.contextWindow??qq.contextWindow,
  limits:model.limits, apiKey:providerApiKey(qq,new SecretVault(masterSecret,fallbackSecrets))});
