import { checkedSettings, type VoiceSettings } from "./voice-dsp";

export interface VoiceSourceInfo {
  label: string;
  kind: "synthesized" | "recorded" | "imported" | "reconstructed";
  text?: string;
  engine?: string;
  voice?: string;
  delivery?: string;
  startSeconds?: number;
  url?: string;
  sha256?: string;
  identityNote?: string;
  instruction?: string;
  seed?: number;
}

export interface SavedVoice {
  id: string;
  voiceKey: string;
  name: string;
  settings: VoiceSettings;
  source: Blob;
  sourceInfo: VoiceSourceInfo;
  updatedAt: string;
}

let database: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("wingen-voice-variations", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("variations", { keyPath: "id" });
      store.createIndex("voiceKey", "voiceKey");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = undefined; reject(request.error ?? new Error("Voice storage unavailable")); };
    request.onblocked = () => { database = undefined; reject(new Error("Close another WinGEN window to open voice storage")); };
  });
}

export async function listVoices(voiceKey: string): Promise<SavedVoice[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction("variations").objectStore("variations").index("voiceKey").getAll(voiceKey);
    request.onsuccess = () => {
      try {
        const rows = (request.result as SavedVoice[]).map(row => ({ ...row, settings: checkedSettings(row.settings) }));
        resolve(rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      } catch (error) { reject(error); }
    };
    request.onerror = () => reject(request.error);
  });
}

export async function saveVoice(voice: SavedVoice): Promise<void> {
  checkedSettings(voice.settings);
  if (!voice.name.trim() || voice.name.length > 80 || !(voice.source instanceof Blob)) throw new Error("Invalid voice variation");
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("variations", "readwrite");
    transaction.objectStore("variations").put(voice);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("Voice save was aborted"));
  });
}

export async function deleteVoice(id: string): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("variations", "readwrite");
    transaction.objectStore("variations").delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function refreshVoiceSource(previous: SavedVoice, source: Blob, sourceInfo: VoiceSourceInfo,
  replacement?: { settings: VoiceSettings; name: string }): Promise<void> {
  if (replacement) checkedSettings(replacement.settings);
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("variations", "readwrite");
    const store = transaction.objectStore("variations");
    const request = store.get(previous.id);
    request.onsuccess = () => {
      const current = request.result as SavedVoice | undefined;
      if (current?.updatedAt !== previous.updatedAt || current.name !== previous.name ||
          current.sourceInfo.sha256 !== previous.sourceInfo.sha256 ||
          JSON.stringify(current.settings) !== JSON.stringify(previous.settings)) return;
      store.put({ ...current, source, sourceInfo, ...(replacement ?? {}), updatedAt: new Date().toISOString() });
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("Voice source refresh was aborted"));
  });
}
