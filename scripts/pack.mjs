// npm run pack: builds dist/fact-check-live-<version>.zip for the Chrome Web
// Store. Only the extension goes in (manifest.json, src/, icons/): no server
// code, tests or node_modules. Stops if src/config.js has no server address,
// because that package could never sign anyone in.
//
// Writes the ZIP itself (deflate from node:zlib) so it needs no dependency
// and works the same on Windows, macOS and Linux. Node 22.2+ (zlib.crc32).
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, crc32 } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const INCLUDE = ['manifest.json', 'src', 'icons'];
const SKIP = /(^|[\\/])(\.[^\\/]*|Thumbs\.db|desktop\.ini)$/i; // dotfiles and OS clutter

function filesUnder(path) {
  if (SKIP.test(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .sort()
    .flatMap((name) => filesUnder(join(path, name)));
}

// One ZIP entry: local header + data now, central directory record later.
// Times are fixed (1 Jan 1980) so the same files always give the same ZIP.
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const { CONFIG } = await import(pathToFileURL(join(root, 'src', 'config.js')).href);
if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) {
  console.error('src/config.js has no supabaseUrl or supabaseKey. Fill it in first (README, "Set up the backend").');
  process.exit(1);
}
if (!CONFIG.privacyUrl) console.warn('Note: src/config.js has no privacyUrl; the Chrome Web Store needs a privacy policy.');

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const entries = INCLUDE.flatMap((p) => filesUnder(join(root, p))).map((file) => ({
  name: relative(root, file).split(sep).join('/'),
  data: readFileSync(file),
}));

const out = join(root, 'dist', `fact-check-live-${manifest.version}.zip`);
mkdirSync(join(root, 'dist'), { recursive: true });
const bytes = zip(entries);
writeFileSync(out, bytes);
console.log(`${relative(root, out)}: ${entries.length} files, ${(bytes.length / 1024).toFixed(1)} KB, version ${manifest.version}`);
