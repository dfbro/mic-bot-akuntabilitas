import { BufferJSON, initAuthCreds, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from 'baileys';
import { WaAuthModel } from '../../db/models.ts';

const encode = (v: unknown) => JSON.stringify(v, BufferJSON.replacer);
const decode = <T>(raw: string): T => JSON.parse(raw, BufferJSON.reviver) as T;

/** Simpan sesi WhatsApp (creds + Signal keys) secara atomik di MongoDB supaya tidak rusak saat server restart. */
export async function useMongoAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAuth: () => Promise<void>;
}> {
  const existing = await WaAuthModel.findById('creds').lean();
  const creds: AuthenticationCreds = existing ? decode<AuthenticationCreds>(existing.data) : initAuthCreds();

  const saveCreds = async () => {
    await WaAuthModel.updateOne({ _id: 'creds' }, { $set: { data: encode(creds) } }, { upsert: true });
  };

  const clearAuth = async () => {
    await WaAuthModel.deleteMany({});
  };

  const keyId = (type: string, id: string) => `${type}:${id}`;

  return {
    state: {
      creds,
      keys: {
        async get(type, ids) {
          const out: { [id: string]: SignalDataTypeMap[typeof type] } = {};
          if (!ids.length) return out;
          const docs = await WaAuthModel.find({ _id: { $in: ids.map((id) => keyId(type, id)) } }).lean();
          const map = new Map(docs.map((d) => [d._id, d.data]));
          for (const id of ids) {
            const raw = map.get(keyId(type, id));
            if (!raw) continue;
            out[id] = decode<SignalDataTypeMap[typeof type]>(raw);
          }
          return out;
        },
        async set(data) {
          const ops: Parameters<typeof WaAuthModel.bulkWrite>[0] = [];
          for (const [category, entries] of Object.entries(data)) {
            if (!entries) continue;
            for (const [id, value] of Object.entries(entries)) {
              const _id = keyId(category, id);
              if (value) {
                ops.push({ updateOne: { filter: { _id }, update: { $set: { data: encode(value) } }, upsert: true } });
              } else {
                ops.push({ deleteOne: { filter: { _id } } });
              }
            }
          }
          if (ops.length) await WaAuthModel.bulkWrite(ops);
        },
      },
    },
    saveCreds,
    clearAuth,
  };
}
