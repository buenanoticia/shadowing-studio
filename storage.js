const DATABASE_NAME = 'shadowing-studio-v1';
const STORE_NAME = 'tracks';
const AUDIO_STORE_NAME = 'audio';
let databasePromise;

function storageError(error) {
  if (error?.name === 'QuotaExceededError') {
    return new Error('端末の保存容量が足りません。使わない音源を削除して、もう一度お試しください。', { cause: error });
  }
  if (error?.name === 'SecurityError' || error?.name === 'InvalidStateError') {
    return new Error('このブラウザでは音源を保存できません。通常のブラウザ画面で開き、保存の設定を確認してください。', { cause: error });
  }
  return new Error('端末内のデータを読み書きできませんでした。ページを開き直してお試しください。', { cause: error });
}

function openDatabase() {
  if (databasePromise) return databasePromise;
  if (!globalThis.indexedDB) {
    return Promise.reject(new Error('このブラウザは端末内の音源保存に対応していません。Safariなどの対応ブラウザで開いてください。'));
  }

  databasePromise = new Promise((resolve, reject) => {
    let request;
    let settled = false;
    try {
      request = indexedDB.open(DATABASE_NAME, 2);
    } catch (error) {
      reject(storageError(error));
      return;
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
      if (!request.result.objectStoreNames.contains(AUDIO_STORE_NAME)) {
        request.result.createObjectStore(AUDIO_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      // A blocked request can succeed after its caller has already been notified.
      if (settled) {
        database.close();
        return;
      }
      settled = true;
      database.onversionchange = () => {
        database.close();
        databasePromise = undefined;
      };
      database.onclose = () => { databasePromise = undefined; };
      resolve(database);
    };
    request.onerror = () => {
      settled = true;
      reject(storageError(request.error));
    };
    request.onblocked = () => {
      settled = true;
      reject(new Error('別のタブで音源の保存処理が使われています。このツールのほかのタブを閉じて、もう一度お試しください。'));
    };
  }).catch(error => {
    databasePromise = undefined;
    throw error;
  });
  return databasePromise;
}

async function transaction(storeNames, mode, operation) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx;
    let result;
    let operationError;
    try {
      tx = database.transaction(storeNames, mode);
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(operationError || storageError(tx.error));
      operation(tx, value => { result = value; }, error => {
        operationError = error;
        tx.abort();
      });
    } catch (error) {
      if (tx) {
        operationError = storageError(error);
        try { tx.abort(); } catch { reject(operationError); }
      } else {
        reject(storageError(error));
      }
    }
  });
}

/** The library never reads the separate audio store or loads its audio bytes. */
export async function listTracks() {
  return transaction([STORE_NAME], 'readonly', (tx, finish) => {
    const request = tx.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => {
      const tracks = request.result.map(({ blob, ...metadata }) => metadata);
      tracks.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      finish(tracks);
    };
  });
}

/** Read one track, including its original audio blob when one is saved. */
export async function getTrack(id) {
  return transaction([STORE_NAME, AUDIO_STORE_NAME], 'readonly', (tx, finish, fail) => {
    const metadataRequest = tx.objectStore(STORE_NAME).get(id);
    const audioRequest = tx.objectStore(AUDIO_STORE_NAME).get(id);
    let metadataReady = false;
    let audioReady = false;
    const combine = () => {
      if (!metadataReady || !audioReady) return;
      try {
        const record = metadataRequest.result;
        const audio = audioRequest.result;
        if (!record) { finish(undefined); return; }
        // Version 1 records may still contain a blob. They remain readable and
        // are split into the two stores when the original file is reimported.
        finish(audio
          ? { ...record, blob: new Blob([audio.data], { type: audio.type || '' }) }
          : record);
      } catch (error) {
        fail(storageError(error));
      }
    };
    metadataRequest.onsuccess = () => { metadataReady = true; combine(); };
    audioRequest.onsuccess = () => { audioReady = true; combine(); };
  });
}

/** Store portable bytes, then atomically commit metadata and optional audio. */
export async function putTrack(track) {
  if (!track || typeof track.id !== 'string' || !track.id) {
    throw new Error('保存する音源の識別情報がありません。音源を選び直してください。');
  }
  const { blob, ...incomingMetadata } = track;
  let audioRecord;
  if (blob !== undefined) {
    if (!blob || typeof blob.arrayBuffer !== 'function') {
      throw new Error('保存する音声ファイルを読み取れません。音源を選び直してください。');
    }
    // Await file I/O before opening a transaction: Safari can automatically
    // close a transaction when control leaves the current event-loop task.
    try {
      audioRecord = { id: track.id, data: await blob.arrayBuffer(), type: blob.type || '' };
    } catch (error) {
      throw storageError(error);
    }
  }
  return transaction([STORE_NAME, AUDIO_STORE_NAME], 'readwrite', (tx, finish, fail) => {
    const store = tx.objectStore(STORE_NAME);
    const request = store.get(track.id);
    request.onsuccess = () => {
      try {
        const previous = request.result || {};
        const next = { ...previous, ...incomingMetadata, updatedAt: Date.now() };
        if (audioRecord) {
          delete next.blob;
          tx.objectStore(AUDIO_STORE_NAME).put(audioRecord);
        }
        // Metadata-only writes leave the audio store untouched (and retain any
        // legacy version 1 blob until a complete audio import replaces it).
        store.put(next);
        const { blob, ...metadata } = next;
        finish(metadata);
      } catch (error) {
        fail(storageError(error));
      }
    };
  });
}

export async function deleteTrack(id) {
  return transaction([STORE_NAME, AUDIO_STORE_NAME], 'readwrite', tx => {
    tx.objectStore(STORE_NAME).delete(id);
    tx.objectStore(AUDIO_STORE_NAME).delete(id);
  });
}

/** Stable across filenames/devices, so imported notes match the same audio. */
export async function fingerprint(file) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('音源の読み込みには安全な接続が必要です。HTTPSの公開URL、またはlocalhostで開いてください。');
  }
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('音声ファイルを選んでください。');
  }
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `audio-${hex}`;
}
