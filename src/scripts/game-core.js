/* Shared game infrastructure. The three worlds keep their rendering and
   simulation independent, but agree on deterministic layout, DOM post data,
   and one cross-world expedition record. */

export const hash32 = (value) => {
  const text = String(value);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

export const hash01 = (value) => hash32(value) / 4294967296;

export const mulberry = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const slugOf = (href) => href?.match(/\/(?:posts|drafts)\/([^/]+)\/?/)?.[1] ?? null;

export function readWorldPosts() {
  return [...document.querySelectorAll('.post-list .post-row')].map((row) => {
    const titleEl = row.querySelector('.title');
    const clone = titleEl?.cloneNode(true);
    clone?.querySelector('.draft-badge')?.remove();
    return {
      href: row.getAttribute('href'),
      slug: slugOf(row.getAttribute('href')),
      title: clone?.textContent.trim().replace(/\s+/g, ' ') ?? '',
      desc: row.querySelector('.desc')?.textContent.trim() ?? '',
      date: row.querySelector('time')?.textContent.trim() ?? '',
      draft: !!titleEl?.querySelector('.draft-badge'),
    };
  });
}

const EXPEDITION_KEY = 'xandreed-expedition-v1';

const ACHIEVEMENTS = {
  vector: [
    { id: 'first-signal', name: 'first signal', hint: 'Read a planet and bank a core.' },
    { id: 'field-fit', name: 'field fit', hint: 'Install a ship module.' },
    { id: 'contact', name: 'contact', hint: 'Reach 250 score in the system.' },
    { id: 'riftbreaker', name: 'riftbreaker', hint: 'Beat any transit portal.' },
    { id: 'deep-run', name: 'deep run', hint: 'Raise transit difficulty to level 3.' },
  ],
  sodium: [
    { id: 'first-exit', name: 'first exit', hint: 'Discover a roadside article.' },
    { id: 'roadbook', name: 'roadbook', hint: 'Discover five articles.' },
    { id: 'send-it', name: 'send it', hint: 'Stay airborne for 1.1 seconds.' },
    { id: 'strike', name: 'strike', hint: 'Knock down every bowling pin.' },
    { id: 'night-legend', name: 'night legend', hint: 'Complete the roadbook.' },
  ],
  canopy: [
    { id: 'first-treasure', name: 'first treasure', hint: 'Open an article chest.' },
    { id: 'awakened', name: 'awakened', hint: 'Unlock the cyclone talent.' },
    { id: 'trailguard', name: 'trailguard', hint: 'Collect 25 forest coins.' },
    { id: 'starbound', name: 'starbound', hint: 'Claim a boss star.' },
    { id: 'crownkeeper', name: 'crownkeeper', hint: 'Claim all three boss stars.' },
  ],
};

const WORLD_NAMES = { vector: 'VECTOR', sodium: 'SODIUM', canopy: 'CANOPY' };
const RANKS = [
  { need: 0, name: 'wanderer' },
  { need: 3, name: 'scout' },
  { need: 6, name: 'pathfinder' },
  { need: 10, name: 'vanguard' },
  { need: 15, name: 'mythic' },
];
const TOTAL = Object.values(ACHIEVEMENTS).flat().length;
const VALID_STAMPS = new Set(
  Object.entries(ACHIEVEMENTS).flatMap(([world, achievements]) =>
    achievements.map((achievement) => `${world}:${achievement.id}`),
  ),
);

function loadExpedition() {
  try {
    const value = JSON.parse(localStorage.getItem(EXPEDITION_KEY) ?? 'null');
    return {
      stamps: new Set(
        (Array.isArray(value?.stamps) ? value.stamps : []).filter((stamp) => VALID_STAMPS.has(stamp)),
      ),
    };
  } catch {
    return { stamps: new Set() };
  }
}

function saveExpedition(state) {
  try {
    localStorage.setItem(EXPEDITION_KEY, JSON.stringify({ stamps: [...state.stamps] }));
  } catch {}
}

const stampId = (world, id) => `${world}:${id}`;

export function createExpedition(world) {
  const state = loadExpedition();
  let button = null;
  let panel = null;
  let toggleHook = () => {};

  const countWorld = (id) =>
    ACHIEVEMENTS[id].filter((achievement) => state.stamps.has(stampId(id, achievement.id))).length;

  const rank = () => {
    const count = state.stamps.size;
    return [...RANKS].reverse().find((entry) => count >= entry.need) ?? RANKS[0];
  };

  const syncButton = () => {
    if (button) button.textContent = `◎ log ${state.stamps.size}/${TOTAL}`;
  };

  const render = () => {
    if (!panel) return;
    const current = rank();
    const next = RANKS.find((entry) => entry.need > state.stamps.size);
    panel.querySelector('[data-game-rank]').textContent = current.name;
    panel.querySelector('[data-game-progress]').textContent = next
      ? `${state.stamps.size}/${TOTAL} stamps · ${next.need - state.stamps.size} to ${next.name}`
      : `${TOTAL}/${TOTAL} stamps · expedition complete`;
    panel.querySelector('[data-game-meter]').style.width = `${(state.stamps.size / TOTAL) * 100}%`;
    panel.querySelector('[data-game-worlds]').innerHTML = Object.entries(ACHIEVEMENTS)
      .map(
        ([worldId, achievements]) => `
          <section class="game-log-world ${worldId === world ? 'current' : ''}">
            <header><b>${WORLD_NAMES[worldId]}</b><span>${countWorld(worldId)}/${achievements.length}</span></header>
            <ol>${achievements
              .map((achievement) => {
                const done = state.stamps.has(stampId(worldId, achievement.id));
                return `<li class="${done ? 'done' : ''}"><i>${done ? '◆' : '◇'}</i><span><b>${achievement.name}</b><small>${achievement.hint}</small></span></li>`;
              })
              .join('')}</ol>
          </section>`,
      )
      .join('');
  };

  const toggle = (open = panel?.hidden) => {
    if (!panel) return;
    panel.hidden = !open;
    toggleHook(open);
    if (open) {
      render();
      panel.querySelector('[data-game-log-close]')?.focus();
    } else button?.focus();
  };

  return {
    award(id) {
      const achievement = ACHIEVEMENTS[world]?.find((entry) => entry.id === id);
      const key = stampId(world, id);
      if (!achievement || state.stamps.has(key)) return null;
      state.stamps.add(key);
      saveExpedition(state);
      syncButton();
      render();
      return { ...achievement, count: state.stamps.size, rank: rank().name };
    },
    has(id) {
      return state.stamps.has(stampId(world, id));
    },
    mount(trigger, { signal, onToggle } = {}) {
      button = trigger;
      toggleHook = onToggle ?? (() => {});
      if (!button) return;
      panel = document.createElement('div');
      panel.className = 'game-log';
      panel.hidden = true;
      panel.innerHTML = `
        <button class="game-log-backdrop" type="button" data-game-log-close aria-label="Close field log"></button>
        <div class="game-log-card" role="dialog" aria-modal="true" aria-label="Expedition field log">
          <header class="game-log-head">
            <div><small>EXPEDITION RANK</small><b data-game-rank></b></div>
            <button type="button" data-game-log-close aria-label="Close field log">✕</button>
          </header>
          <div class="game-log-summary"><span data-game-progress></span><div><i data-game-meter></i></div></div>
          <div class="game-log-worlds" data-game-worlds></div>
          <p>Each world keeps its own progression. The field log records the feats that connect them.</p>
        </div>`;
      document.body.append(panel);
      syncButton();
      render();
      button.addEventListener('click', () => toggle(true), { signal });
      panel.addEventListener(
        'click',
        (event) => {
          if (event.target.closest?.('[data-game-log-close]')) toggle(false);
        },
        { signal },
      );
      addEventListener(
        'keydown',
        (event) => {
          if (event.key === 'Escape' && !panel.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation();
            toggle(false);
          }
        },
        { signal, capture: true },
      );
      signal?.addEventListener('abort', () => panel?.remove(), { once: true });
    },
    get count() {
      return state.stamps.size;
    },
    get rank() {
      return rank().name;
    },
  };
}
