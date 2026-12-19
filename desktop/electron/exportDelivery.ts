import { randomUUID } from 'node:crypto';
import { createWriteStream, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dialog, shell, type BrowserWindow } from 'electron';
import type {
  ExportSaveProgress, RenderedExportInfo, SavedExport, SaveExportsRequest, SaveExportsResult,
} from '../../contracts/rebuild/desktop';
import {
  artifactRoute, contentLength, renderedRoute, resolveArtifact, selectedFilename,
  type ArtifactRoute, type ExportArtifact,
} from './exportArtifacts';
import { proxy } from './protocol';
import type { Endpoint } from './supervisor';

const saveErrors = new Set([
  'EXPORT_URL_REJECTED', 'EXPORT_REQUEST_REJECTED', 'EXPORT_FORMAT_REJECTED', 'EXPORT_FILENAME_INVALID',
  'EXPORT_EXTENSION_CONFLICT', 'EXPORT_RESOURCE_UNAVAILABLE', 'EXPORT_INTEGRITY_FAILED',
  'EXPORT_DESTINATION_CHANGED', 'EXPORT_DESTINATION_UNSAFE', 'EXPORT_SAVE_FAILED',
]);
const supportedOperationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxResources = 32;
const maxSavedActions = 128;
const hardLinkUnavailable = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV']);

interface ActiveSave {
  id: string;
  controller: AbortController;
  bundle?: string;
  transfer?: Promise<SavedExport>;
}

function validateRequest(value: unknown): { request: SaveExportsRequest; routes: ArtifactRoute[] } {
  if (!value || typeof value !== 'object') throw new Error('EXPORT_REQUEST_REJECTED');
  const request = value as SaveExportsRequest;
  if (typeof request.operationId !== 'string' || !supportedOperationId.test(request.operationId) ||
      typeof request.multiple !== 'boolean' || !Array.isArray(request.resources) || !request.resources.length ||
      request.resources.length > (request.multiple ? maxResources : 1) ||
      (request.projectName !== undefined && (typeof request.projectName !== 'string' || request.projectName.length > 512)) ||
      (request.defaultFolder !== null && (typeof request.defaultFolder !== 'string' || request.defaultFolder.length > 4096))) {
    throw new Error('EXPORT_REQUEST_REJECTED');
  }
  const routes = request.resources.map(artifactRoute);
  if (new Set(routes.map(route => route.resource)).size !== routes.length) throw new Error('EXPORT_REQUEST_REJECTED');
  return { request, routes };
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function samePath(first: string, second: string): boolean {
  return path.relative(first, second) === '';
}

function sameIdentity(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function sameFile(first: Stats | null, second: Stats | null): boolean {
  if (!first || !second) return first === second;
  return sameIdentity(first, second) && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

async function fileSnapshot(file: string): Promise<Stats | null> {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('EXPORT_DESTINATION_UNSAFE');
  return stat;
}

async function publishNewExport(temp: string, target: string, signal: AbortSignal): Promise<void> {
  try {
    // A hard link publishes the verified file only if the destination is still free.
    await fs.link(temp, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error('EXPORT_DESTINATION_CHANGED');
    if (!code || !hardLinkUnavailable.has(code)) throw error;

    // FAT and some network shares cannot link files. Reserve the name exclusively,
    // then replace that empty reservation with the verified staging file.
    signal.throwIfAborted();
    const reservation = await fs.open(target, 'wx').catch((failure: NodeJS.ErrnoException) => {
      if (failure.code === 'EEXIST') throw new Error('EXPORT_DESTINATION_CHANGED');
      throw failure;
    });
    const reserved = await reservation.stat().finally(() => reservation.close());
    const isReservation = (found: Stats | null) => found && sameIdentity(reserved, found) && found.size === 0;
    try {
      if (!isReservation(await fileSnapshot(target))) throw new Error('EXPORT_DESTINATION_CHANGED');
      signal.throwIfAborted();
      await fs.rename(temp, target);
    } catch (failure) {
      if (isReservation(await fileSnapshot(target).catch(() => null))) await fs.unlink(target).catch(() => {});
      throw failure;
    }
    return;
  }
  await fs.unlink(temp).catch(() => {});
}

async function destinationFolder(value: string | null): Promise<string | undefined> {
  if (!value || !path.isAbsolute(value) || value.includes('\0') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) return undefined;
  try { return (await fs.stat(value)).isDirectory() ? value : undefined; }
  catch { return undefined; }
}

function errorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return saveErrors.has(code) ? code : 'EXPORT_SAVE_FAILED';
}

async function checkZipFooter(file: Awaited<ReturnType<typeof fs.open>>, bytes: number): Promise<boolean> {
  const tail = Buffer.alloc(Math.min(bytes, 65557));
  const start = bytes - tail.length;
  if ((await file.read(tail, 0, tail.length, start)).bytesRead !== tail.length) return false;
  for (let cursor = tail.length - 22; cursor >= 0; cursor--) {
    if (tail.readUInt32LE(cursor) !== 0x06054b50 || cursor + 22 + tail.readUInt16LE(cursor + 20) !== tail.length) continue;
    const items = tail.readUInt16LE(cursor + 10);
    const size = tail.readUInt32LE(cursor + 12);
    const offset = tail.readUInt32LE(cursor + 16);
    if (items === 0 || tail.readUInt16LE(cursor + 8) !== items ||
        tail.readUInt16LE(cursor + 4) !== 0 || tail.readUInt16LE(cursor + 6) !== 0) return false;
    if (items !== 0xffff && size > 0 && offset > 0 && offset + size === start + cursor) return true;
    // A ZIP64 record can exist with non-sentinel central-directory values.
    const locatorPosition = start + cursor - 20;
    if (locatorPosition < 0) return false;
    const locator = Buffer.alloc(20);
    if ((await file.read(locator, 0, 20, locatorPosition)).bytesRead !== 20 ||
        locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) return false;
    const recordOffset = Number(locator.readBigUInt64LE(8));
    if (!Number.isSafeInteger(recordOffset) || recordOffset + 56 > locatorPosition) return false;
    const record = Buffer.alloc(56);
    if ((await file.read(record, 0, 56, recordOffset)).bytesRead !== 56 || record.readUInt32LE(0) !== 0x06064b50 ||
        BigInt(recordOffset) + 12n + record.readBigUInt64LE(4) !== BigInt(locatorPosition) ||
        record.readUInt32LE(16) !== 0 || record.readUInt32LE(20) !== 0 ||
        record.readBigUInt64LE(24) !== record.readBigUInt64LE(32)) return false;
    const directorySize = record.readBigUInt64LE(40);
    const directoryOffset = record.readBigUInt64LE(48);
    return directorySize > 0n && directoryOffset > 0n && directorySize + directoryOffset === BigInt(recordOffset);
  }
  return false;
}

async function verifyStagedExport(
  temporary: string, artifact: ExportArtifact, bytes: number, expected: number | null,
): Promise<Stats> {
  const file = await fs.open(temporary, 'r+');
  try {
    const stat = await file.stat();
    if (stat.size !== bytes || (expected !== null && expected !== bytes) ||
        (!bytes && !(artifact.route.allowsEmpty && expected === 0))) throw new Error('EXPORT_INTEGRITY_FAILED');
    if (!artifact.route.asset && bytes) {
      const prefix = Buffer.alloc(Math.min(bytes, 512));
      if ((await file.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length) throw new Error('EXPORT_INTEGRITY_FAILED');
      const signature = prefix.toString('utf8');
      let valid: boolean;
      switch (artifact.extension) {
        case 'mp4':
        case 'm4a': valid = prefix.length >= 16 && prefix.toString('ascii', 4, 8) === 'ftyp'; break;
        case 'mp3': valid = /^ID3/.test(signature) || (prefix.length > 1 && prefix[0] === 0xff && (prefix[1] & 0xe0) === 0xe0); break;
        case 'wav': valid = /^(RIFF|RF64)$/.test(prefix.toString('ascii', 0, 4)) && prefix.toString('ascii', 8, 12) === 'WAVE'; break;
        case 'zip': valid = prefix.length >= 4 && prefix.readUInt32LE(0) === 0x04034b50 && await checkZipFooter(file, bytes); break;
        case 'json': valid = /^\s*(?:\[|\{)/.test(signature); break;
        case 'vtt': valid = /^\s*WEBVTT(?:\s|$)/.test(signature); break;
        default: valid = !prefix.includes(0);
      }
      if (!valid) throw new Error('EXPORT_INTEGRITY_FAILED');
    }
    await file.sync();
    return stat;
  } finally {
    await file.close();
  }
}

export class ExportDelivery {
  private active: ActiveSave | null = null;
  private readonly saved = new Map<string, { file: SavedExport; snapshot: Stats }>();

  constructor(
    private readonly getEndpoint: () => Endpoint,
    private readonly getWindow: () => BrowserWindow | null,
    private readonly privateRoot: string,
    private readonly exportsRoot: string,
  ) {}

  cancel(id: unknown): void {
    const active = this.active;
    if (!active || id !== active.id || active.controller.signal.aborted) return;
    if (active.bundle) {
      try {
        void proxy(new Request(`aive://app${active.bundle}`, {
          method: 'DELETE', signal: AbortSignal.timeout(5_000),
        }), this.getEndpoint()).then(response => response.body?.cancel()).catch(() => {});
      } catch { /* Engine shutdown also interrupts the transfer. */ }
    }
    active.controller.abort();
  }

  async close(): Promise<void> {
    const active = this.active;
    this.cancel(active?.id);
    await active?.transfer?.catch(() => {});
    this.saved.clear();
  }

  private async resource(route: ArtifactRoute, method: 'GET' | 'HEAD', signal: AbortSignal): Promise<Response> {
    const response = await proxy(new Request(`aive://app${route.resource}`, { method, signal }), this.getEndpoint());
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new Error('EXPORT_RESOURCE_UNAVAILABLE');
    }
    return response;
  }

  async inspectRendered(videoId: unknown): Promise<RenderedExportInfo> {
    const route = renderedRoute(videoId);
    const response = await this.resource(route, 'HEAD', AbortSignal.timeout(15_000));
    const artifact = resolveArtifact(route, '', response);
    return { format: artifact.extension as RenderedExportInfo['format'], bytes: contentLength(response) };
  }

  async revealRendered(videoId: unknown): Promise<void> {
    const route = renderedRoute(videoId);
    const { format, bytes } = await this.inspectRendered(videoId);
    const expectedName = `${route.renderedId}_${format === 'mp4' ? 'edited' : 'audio'}.${format}`;
    const root = await fs.realpath(this.exportsRoot);
    const privateRoot = await fs.realpath(this.privateRoot);
    const file = path.join(root, expectedName);
    const stat = await fileSnapshot(file);
    if (!isWithin(privateRoot, root) || !stat || !stat.size ||
        (bytes !== null && stat.size !== bytes) || !samePath(await fs.realpath(file), file)) throw new Error('EXPORT_RESOURCE_UNAVAILABLE');
    shell.showItemInFolder(file);
  }

  async showSaved(id: unknown, action: unknown): Promise<void> {
    const saved = typeof id === 'string' ? this.saved.get(id) : undefined;
    if (!saved || (action !== 'open' && action !== 'reveal') ||
        (action === 'open' && !saved.file.canOpen)) throw new Error('EXPORT_ACTION_REJECTED');
    const file = saved.file.path;
    if (!sameFile(saved.snapshot, await fileSnapshot(file)) || !samePath(await fs.realpath(file), file)) {
      this.saved.delete(saved.file.id);
      throw new Error('EXPORT_DESTINATION_CHANGED');
    }
    if (action === 'reveal') return shell.showItemInFolder(file);
    if (await shell.openPath(file)) throw new Error('EXPORT_OPEN_FAILED');
  }

  async save(value: unknown): Promise<SaveExportsResult> {
    const { request, routes } = validateRequest(value);
    if (this.active) throw new Error('EXPORT_SAVE_BUSY');
    const window = this.getWindow();
    if (!window || window.isDestroyed()) throw new Error('EXPORT_REQUEST_REJECTED');
    const controller = new AbortController();
    const engineSignal = this.getEndpoint().signal;
    const signal = AbortSignal.any([controller.signal, engineSignal]);
    const active: ActiveSave = { id: request.operationId, controller };
    this.active = active;
    const result: SaveExportsResult = { files: [], cancelled: false, failures: [] };
    const progress = (index: number, phase: ExportSaveProgress['phase'], bytes = 0, totalBytes: number | null = null, destination?: string) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('aive:exportSaveProgress', { operationId: request.operationId, index, count: routes.length, phase, bytes, totalBytes, destination });
      }
    };
    try {
      const defaultPath = await destinationFolder(request.defaultFolder);
      let batchFolder: string | undefined;
      if (request.multiple) {
        progress(0, 'choosing');
        const selected = await dialog.showOpenDialog(window, { title: 'Choose a folder for deliverables', defaultPath, properties: ['openDirectory', 'createDirectory'] });
        if (selected.canceled || !selected.filePaths[0]) return { ...result, cancelled: true };
        batchFolder = selected.filePaths[0];
      }
      for (const [index, route] of routes.entries()) {
        if (signal.aborted) {
          if (!controller.signal.aborted) result.failures.push({ index, code: 'EXPORT_RESOURCE_UNAVAILABLE' });
          break;
        }
        try {
          progress(index, 'preparing');
          const headers = route.fixed ? undefined : await this.resource(route, 'HEAD', signal);
          const artifact = resolveArtifact(route, request.projectName ?? '', headers);
          let selectedPath: string | undefined;
          if (batchFolder) {
            selectedPath = path.join(batchFolder, artifact.name);
          } else {
            progress(index, 'choosing');
            const chosen = await dialog.showSaveDialog(window, {
              title: 'Save export',
              defaultPath: defaultPath ? path.join(defaultPath, artifact.name) : artifact.name,
              filters: [{ name: artifact.filter, extensions: [artifact.extension] }],
            });
            if (!chosen.canceled) selectedPath = chosen.filePath;
          }
          if (!selectedPath) return { ...result, cancelled: true };
          signal.throwIfAborted();
          const directory = await fs.realpath(path.dirname(selectedPath));
          const privateRoot = await fs.realpath(this.privateRoot);
          if (isWithin(privateRoot, directory)) throw new Error('EXPORT_DESTINATION_UNSAFE');
          const directoryIdentity = await fs.stat(directory);
          if (!directoryIdentity.isDirectory()) throw new Error('EXPORT_DESTINATION_UNSAFE');
          const target = path.join(directory, selectedFilename(selectedPath, artifact.extension));
          const existing = await fileSnapshot(target);
          // The dialog's overwrite check may concern a different name after extension normalization.
          if (existing) {
            const answer = await dialog.showMessageBox(window, {
              type: 'warning', title: 'Replace file?', message: `Replace ${path.basename(target)}?`,
              detail: target, buttons: ['Keep existing file', 'Replace file'], defaultId: 0, cancelId: 0, noLink: true,
            });
            if (answer.response !== 1) {
              if (!batchFolder) return { ...result, cancelled: true };
              result.failures.push({ index, code: 'EXPORT_REPLACEMENT_DECLINED' });
              continue;
            }
          }
          signal.throwIfAborted();
          active.transfer = this.transfer(artifact, target, existing, directoryIdentity, signal, (phase, bytes, total) => {
            progress(index, phase, bytes, total, target);
          });
          result.files.push(await active.transfer);
        } catch (error) {
          if (controller.signal.aborted) break;
          result.failures.push({ index, code: engineSignal.aborted ? 'EXPORT_RESOURCE_UNAVAILABLE' : errorCode(error) });
          if (engineSignal.aborted) break;
        } finally {
          active.transfer = undefined;
        }
      }
      result.cancelled = controller.signal.aborted;
      return result;
    } finally {
      this.active = null;
    }
  }

  private async transfer(
    artifact: ExportArtifact, target: string, existing: Stats | null, directoryIdentity: Stats, signal: AbortSignal,
    progress: (phase: ExportSaveProgress['phase'], bytes: number, total: number | null) => void,
  ): Promise<SavedExport> {
    const temp = path.join(path.dirname(target), `.aivora-${randomUUID()}.part`);
    progress('preparing', 0, null);
    const isBundle = artifact.route.resource.endsWith('/evidence/bundle');
    const active = this.active;
    if (active && isBundle) active.bundle = artifact.route.resource;
    let response: Response;
    try {
      response = await this.resource(artifact.route, 'GET', signal);
    } finally {
      if (active && isBundle) active.bundle = undefined;
    }
    let reader: Readable | undefined;
    try {
      const actual = resolveArtifact(artifact.route, '', response);
      const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (!response.body || mime !== artifact.mime || actual.extension !== artifact.extension) throw new Error('EXPORT_FORMAT_REJECTED');
      const total = contentLength(response);
      let bytes = 0;
      let lastProgress = 0;
      progress('transferring', bytes, total);
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          if (total !== null && bytes > total) return done(new Error('EXPORT_INTEGRITY_FAILED'));
          const now = Date.now();
          if (now - lastProgress >= 150) {
            lastProgress = now;
            progress('transferring', bytes, total);
          }
          done(null, chunk);
        },
      });
      reader = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
      await pipeline(reader, meter, createWriteStream(temp, { flags: 'wx' }), { signal });
      progress('verifying', bytes, total);
      const staged = await verifyStagedExport(temp, artifact, bytes, total);
      signal.throwIfAborted();
      const current = await fileSnapshot(target);
      const directory = path.dirname(target);
      if (!sameFile(existing, current) || !samePath(await fs.realpath(directory), directory) ||
          !sameIdentity(directoryIdentity, await fs.stat(directory))) {
        throw new Error('EXPORT_DESTINATION_CHANGED');
      }
      signal.throwIfAborted();
      if (existing) {
        await fs.rename(temp, target);
      } else {
        await publishNewExport(temp, target, signal);
      }
      const published = await fileSnapshot(target);
      if (!published || bytes !== published.size || staged.dev !== published.dev ||
          (!sameIdentity(staged, published) && staged.mtimeMs !== published.mtimeMs)) {
        throw new Error('EXPORT_INTEGRITY_FAILED');
      }
      const file = { id: randomUUID(), path: target, bytes, canOpen: !artifact.route.asset };
      if (this.saved.size >= maxSavedActions) {
        const oldest = this.saved.keys().next().value;
        if (oldest) this.saved.delete(oldest);
      }
      this.saved.set(file.id, { file, snapshot: published });
      return file;
    } finally {
      if (!reader) await response.body?.cancel().catch(() => {});
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }
}
