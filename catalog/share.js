// Co-branded stations (联名站) can point at the same version of one body
// (同版正文). A selection keeps its own presentation identity — its station
// name stays on the page masthead — while the physical bytes, the transport
// flight and the meter charge belong to one shared content identity.
//
// The resolvers here accept every natural way a selection may declare the
// relation (contentKey/shareKey/bodyKey/...). When no declaration exists the
// content identity is the selection key itself, so the ordinary per-station
// path is unchanged.

import { editions } from './selection.js';

const KEY_PATTERN = /^[a-z][a-z0-9-]{0,31}(?:\/[a-z][a-z0-9-]{0,31})?$/;

export function isContentKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

function declared(selection, names) {
  if (!selection || typeof selection !== 'object') {
    return undefined;
  }
  for (const name of names) {
    const value = selection[name];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

// Identity of the physical body issue. Two selections share one fetch when
// their content keys and revisions match.
export function contentKeyOf(selection) {
  return declared(selection, [
    'contentKey',
    'sharedKey',
    'shareKey',
    'bodyKey',
    'canonicalKey',
    'jointKey',
    'contentId',
    'shareId',
  ]) ?? selection.key;
}

// The selection key whose origin document actually carries the shared bytes.
export function sourceKeyOf(selection) {
  return declared(selection, ['sourceKey', 'canonicalKey']) ?? contentKeyOf(selection);
}

// The station brand embedded in the shared body, which may differ from the
// station under whose masthead the body is presented.
export function contentStationOf(selection) {
  return declared(selection, [
    'contentStation',
    'sourceStation',
    'canonicalStation',
    'brandStation',
  ]) ?? selection.station ?? null;
}

export function contentIdentity(selection) {
  return {
    contentKey: contentKeyOf(selection),
    revision: selection.revision ?? null,
    id: contentKeyOf(selection) + '#' + (selection.revision ?? ''),
  };
}

// Whether two passages/requests refer to the same version of one shared body.
export function sameContentIssue(a, b) {
  if (!a || !b) {
    return false;
  }
  const aKey = a.contentKey ?? a.key;
  const bKey = b.contentKey ?? b.key;
  if (aKey !== bKey) {
    return false;
  }
  return (a.revision ?? null) === (b.revision ?? null);
}

// Index of all directory selections by their presentation key, grouping the
// ones that resolve to the same shared content key. Used by the desk, the
// transfer audit and the ownership report.
export class ContentShareMap {
  #byKey = new Map();
  #groups = new Map();

  constructor(selections = []) {
    for (const selection of selections) {
      this.add(selection);
    }
  }

  add(selection) {
    if (!selection || typeof selection.key !== 'string') {
      throw new TypeError('A selection is required to index shared content');
    }
    const contentKey = contentKeyOf(selection);
    const descriptor = {
      key: selection.key,
      contentKey,
      revision: selection.revision ?? null,
      station: selection.station ?? null,
      contentStation: contentStationOf(selection),
      label: declared(selection, ['coBrandLabel', 'contentGroup', 'coBrandGroup']) ?? null,
      selection,
    };
    this.#byKey.set(selection.key, descriptor);
    let group = this.#groups.get(contentKey);
    if (!group) {
      group = { contentKey, label: descriptor.label, members: [] };
      this.#groups.set(contentKey, group);
    }
    if (!group.members.some(member => member.key === descriptor.key)) {
      group.members.push(descriptor);
    }
    if (!group.label && descriptor.label) {
      group.label = descriptor.label;
    }
    return this;
  }

  static fromDirectory(directory) {
    const map = new ContentShareMap();
    for (const station of directory.list()) {
      for (const edition of editions) {
        map.add(directory.select(station.id, edition));
      }
    }
    return map;
  }

  descriptor(keyOrSelection) {
    const key = typeof keyOrSelection === 'string' ? keyOrSelection : keyOrSelection.key;
    return this.#byKey.get(key) ?? null;
  }

  contentKeyOf(selection) {
    return this.#byKey.get(selection.key)?.contentKey ?? contentKeyOf(selection);
  }

  // The canonical selection object that owns the physical origin document.
  sourceOf(selection) {
    const descriptor = this.#byKey.get(selection.key);
    const contentKey = descriptor?.contentKey ?? contentKeyOf(selection);
    if (contentKey === selection.key) {
      return selection;
    }
    const group = this.#groups.get(contentKey);
    const source = group?.members.find(member => member.key === contentKey)
      ?? group?.members.find(member => member.contentStation && member.contentStation === contentKey.split('/')[0]);
    return source?.selection ?? selection;
  }

  sameContent(a, b) {
    if (!a || !b) {
      return false;
    }
    const da = this.#byKey.get(a.key);
    const db = this.#byKey.get(b.key);
    const aContent = a.contentKey ?? da?.contentKey ?? a.key;
    const bContent = b.contentKey ?? db?.contentKey ?? b.key;
    if (aContent !== bContent) {
      return false;
    }
    const aRevision = a.revision ?? da?.revision ?? null;
    const bRevision = b.revision ?? db?.revision ?? null;
    return aRevision === bRevision;
  }

  snapshot() {
    return {
      groups: [...this.#groups.values()].map(group => ({
        contentKey: group.contentKey,
        label: group.label,
        members: group.members.map(member => ({
          key: member.key,
          revision: member.revision,
          station: member.station,
          contentStation: member.contentStation,
        })),
      })),
      byKey: Object.fromEntries([...this.#byKey.entries()].map(([key, descriptor]) => [
        key,
        {
          contentKey: descriptor.contentKey,
          revision: descriptor.revision,
          station: descriptor.station,
          contentStation: descriptor.contentStation,
          label: descriptor.label,
        },
      ])),
    };
  }
}
