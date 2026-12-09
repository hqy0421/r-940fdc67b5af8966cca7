import { clockLabel, serviceSummary } from '../catalog/brief.js';
import { element, metrics, mount, table } from './elements.js';

export class BriefView {
  #root = mount('brief');
  #directory;
  #brief = null;
  #tableArea = null;
  #search = '';
  #page = 0;
  #pageSize = 10;

  constructor(directory) {
    this.#directory = directory;
    this.#root.append(
      element('h2', '线路简报'),
      element('p', '选一个目的地打开。完成的预取可直接用于同版简报。', 'hint'),
    );
  }

  present(brief, identity = {}) {
    this.#brief = brief;
    this.#search = '';
    this.#page = 0;
    const key = identity.key ?? brief.key;
    const [id, editionFromKey] = key.split('/');
    const stationId = identity.station ?? id;
    const edition = identity.edition ?? editionFromKey;
    const station = this.#directory.station(stationId);
    const summary = serviceSummary(brief);
    const mode = identity.mode === 'cold' ? '直接读取' : '使用预取';
    const editionLabel = edition === 'night' ? '夜班' : '日班';
    const heading = element('h2', station.name + ' · ' + editionLabel);
    heading.tabIndex = -1;
    const description = element('p', station.description + '，' + mode + '。', 'hint');
    const children = [heading, description];
    if (identity.shared) {
      const sourceStationId = identity.contentStation;
      const sourceName = sourceStationId && this.#directory.hasStation(sourceStationId)
        ? this.#directory.station(sourceStationId).name
        : null;
      const note = element('p', null, 'co-brand-note');
      note.append(document.createTextNode('联名同版正文'));
      if (sourceName) {
        note.append(document.createTextNode(' · 与「' + sourceName + '」' + editionLabel + '为同一版正文，已直接复用码头取到的内容'));
      }
      note.append(document.createTextNode('；实际页首仍为本站「' + station.name + '」。'));
      children.push(note);
    }
    const facts = metrics([
      ['开行', clockLabel(brief.start)],
      ['到达', clockLabel(brief.end)],
      ['运行', summary.elapsed + ' 分钟'],
      ['中途停靠', summary.dwell + ' 分钟'],
      ['停站数', summary.count],
    ]);
    const search = element('input');
    search.type = 'search';
    search.placeholder = '筛选站名或站台';
    search.setAttribute('aria-label', '筛选简报停站');
    search.addEventListener('input', () => {
      this.#search = search.value.trim().toLowerCase();
      this.#page = 0;
      this.#renderCalls();
    });
    this.#tableArea = element('div');
    this.#root.dataset.key = key;
    this.#root.dataset.station = stationId;
    this.#root.dataset.edition = edition ?? '';
    this.#root.dataset.mode = identity.mode ?? '';
    this.#root.dataset.receipt = identity.receipt ?? '';
    this.#root.dataset.shared = identity.shared ? 'yes' : 'no';
    children.push(facts, search, this.#tableArea);
    this.#root.replaceChildren(...children);
    if (summary.longest) {
      const leg = summary.longest;
      this.#root.append(element('small', '最长区间：' + leg.from + ' 至 ' + leg.to + '，' + leg.minutes + ' 分钟。'));
    }
    this.#renderCalls();
  }

  #renderCalls() {
    const rows = this.#brief.calls.filter(call => {
      const text = call.place + ' ' + call.platform;
      return text.toLowerCase().includes(this.#search);
    });
    const start = this.#page * this.#pageSize;
    const page = rows.slice(start, start + this.#pageSize);
    const grid = table(
      ['序', '停站', '到达', '发车', '站台'],
      page.map(call => [
        call.sequence,
        call.place,
        clockLabel(call.arrival),
        clockLabel(call.departure),
        call.platform,
      ]),
      '没有符合筛选的停站',
    );
    const nav = element('div', null, 'section-title');
    const prev = element('button', '上一页');
    prev.disabled = this.#page === 0;
    prev.addEventListener('click', () => {
      this.#page--;
      this.#renderCalls();
    });
    const next = element('button', '下一页');
    next.disabled = start + page.length >= rows.length;
    next.addEventListener('click', () => {
      this.#page++;
      this.#renderCalls();
    });
    const count = rows.length ? (start + 1) + '–' + (start + page.length) + ' / ' + rows.length : '0';
    nav.append(prev, element('span', count), next);
    const note = element('details');
    note.append(element('summary', '本页调度提示'));
    for (const call of page) {
      note.append(element('p', call.place + ' · ' + call.notice));
    }
    this.#tableArea.replaceChildren(grid, nav, note);
  }
}
