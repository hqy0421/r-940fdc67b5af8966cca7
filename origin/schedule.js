import { readFile } from 'node:fs/promises';
import { encodeBrief } from '../catalog/brief.js';
import { Directory, editions, selectionKey } from '../catalog/selection.js';

const sections = ['东口', '车场', '换乘厅', '北口', '值守站', '终到线'];
const notices = [
  '在进站端交接乘务记录，核对下一段的到发时刻。',
  '本站安排短停，按当班站台标志引导换乘。',
  '车辆在折返端待避，按时刻表预留通过时间。',
  '开行前核对接续车次并广播下一站的换乘方向。',
];

function composeCalls(spec, edition) {
  const night = edition === 'night';
  const size = spec.count + (night ? 3 : 0);
  let minute = (night ? 21 : 6) * 60 + spec.offset;
  const calls = [];
  for (let i = 0; i < size; i++) {
    const branch = (i + spec.offset) % sections.length;
    const dwell = 1 + ((branch + Number(night)) % 4);
    const departure = minute + dwell;
    const sector = Math.floor(i / sections.length) + 1;
    calls.push({
      sequence: i + 1,
      place: spec.name + sector + '区' + sections[branch],
      arrival: minute,
      departure,
      platform: String((branch % 3) + 1) + (night ? 'B' : 'A'),
      notice: notices[(branch + sector) % notices.length],
    });
    minute = departure + 3 + (i % 7);
  }
  return calls;
}

export async function loadSchedule() {
  const source = new URL('../samples/stations.json', import.meta.url);
  const specs = JSON.parse(await readFile(source, 'utf8'));
  const documents = new Map();
  const issueIndex = new Map();
  const manifest = specs.map(spec => {
    const issues = {};
    for (const edition of editions) {
      const calls = composeCalls(spec, edition);
      const revision = 'service-1.' + spec.offset + '.' + edition;
      const body = encodeBrief({
        schema: 1,
        station: spec.id,
        edition,
        revision,
        calls,
      });
      const key = selectionKey(spec.id, edition);
      documents.set(key, { body, revision });
      issues[edition] = {
        revision,
        stops: calls.length,
        bytes: body.length,
        ttlMs: edition === 'night' ? 45000 : 30000,
      };
      issueIndex.set(key, issues[edition]);
    }
    return {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      district: spec.district,
      editions: issues,
    };
  });

  // Co-branded stations that point at the same version of one body share the
  // source station's exact document and issue metadata. Each follower keeps
  // its own directory selection (and therefore its own page masthead); only
  // the physical content identity is shared. A follower's other editions
  // (e.g. 南闸夜班) and any later independent revision stay its own document.
  for (const spec of specs) {
    const link = spec.coBrand;
    if (!link || !Array.isArray(link.issues)) {
      continue;
    }
    const targetStation = manifest.find(item => item.id === spec.id);
    for (const item of link.issues) {
      const edition = item.edition;
      if (!editions.includes(edition)) {
        throw new Error('Unknown co-brand edition for ' + spec.id);
      }
      const sourceKey = selectionKey(item.sourceStation, edition);
      const targetKey = selectionKey(spec.id, edition);
      const sourceDocument = documents.get(sourceKey);
      const sourceIssue = issueIndex.get(sourceKey);
      if (!sourceDocument || !sourceIssue) {
        throw new Error('Co-brand source issue missing: ' + sourceKey);
      }
      documents.set(targetKey, sourceDocument);
      const targetIssue = targetStation.editions[edition];
      Object.assign(targetIssue, {
        revision: sourceIssue.revision,
        stops: sourceIssue.stops,
        bytes: sourceIssue.bytes,
        ttlMs: sourceIssue.ttlMs,
        contentKey: sourceKey,
        sourceKey,
        contentStation: item.sourceStation,
        contentGroup: link.group ?? null,
        coBrandLabel: link.label ?? null,
      });
      issueIndex.set(targetKey, targetIssue);
    }
  }

  const directory = new Directory(manifest);
  return { manifest, documents, directory };
}
