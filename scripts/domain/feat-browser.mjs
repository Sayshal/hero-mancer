import { excludedUuids } from '../data/document-loader.mjs';
import { safeEnrichHTML, stripNoiseParenthetical } from '../utils/html-text.mjs';
import * as compare from './compare.mjs';

const CompendiumBrowser = dnd5e.applications.CompendiumBrowser;

/** Index fields for filtering and prereq surfacing; activity, advancement, and description data come from the full doc in hydrateEntry. */
const INDEX_FIELDS = new Set(['system.type.value', 'system.type.subtype', 'system.prerequisites.level', 'system.prerequisites.repeatable', 'system.source']);

/** @type {{cache: Map<string, FeatEntry>, ready: boolean, promise: ?Promise<void>}} */
const state = { cache: new Map(), ready: false, promise: null };

/**
 * @typedef {object} FeatEntry Normalized feat-index row used by the feat browser.
 * @property {string} uuid Compendium uuid.
 * @property {string} name Feat name.
 * @property {?string} img Feat icon.
 * @property {string} subtype `general`/`origin`/`fightingStyle`/`epicBoon`/empty.
 * @property {string} book Source book code.
 * @property {string} rules `2014`/`2024`/`unknown`.
 * @property {?number} prereqLevel Minimum character level.
 * @property {boolean} repeatable True when repeatable.
 * @property {string[]} reqItems Item identifiers, any one of which satisfies the prerequisite.
 * @property {Set<string>} actionBuckets Combat-action buckets (`action`/`bonus`/`reaction`/`passive`).
 * @property {boolean} hasASI True when any AbilityScoreImprovement advancement exists.
 * @property {Set<string>} abilityIncreases Ability keys this feat's ASI advancements can raise.
 * @property {boolean} grantsSpell True when any granted/choice item is a spell, or any activity casts a spell.
 * @property {string} descriptionHtml Pre-enriched HTML.
 */

/**
 * Build the feat index from dnd5e source-configured packs; pre-enriches descriptions.
 * @param {object} [opts] Init options.
 * @param {boolean} [opts.force] Rebuild even when ready.
 * @returns {Promise<void>} Resolves when index ready.
 */
export function initFeatIndex({ force = false } = {}) {
  if (state.ready && !force) return Promise.resolve();
  if (state.promise && !force) return state.promise;
  state.promise = (async () => {
    state.cache.clear();
    const excluded = excludedUuids('feat');
    const results = await CompendiumBrowser.fetch(Item, { types: new Set(['feat']), indexFields: new Set(INDEX_FIELDS) });
    const jobs = [];
    for (const entry of results) {
      if (entry.system?.type?.value !== 'feat') continue;
      if (excluded.has(entry.uuid)) continue;
      const normalized = normalizeEntry(entry);
      state.cache.set(entry.uuid, normalized);
      jobs.push(hydrateEntry(entry, normalized));
    }
    await Promise.all(jobs);
    state.ready = true;
  })();
  return state.promise;
}

/** Drop the feat index so the next `initFeatIndex` call rebuilds. */
export function clearFeatIndex() {
  state.cache.clear();
  state.ready = false;
  state.promise = null;
}

/**
 * Resolve uuids to feat entries, building the ones the feat index doesn't hold.
 * @param {string[]} uuids Feat uuids.
 * @returns {Promise<FeatEntry[]>} Entries that resolve.
 */
export async function loadFeatEntries(uuids) {
  await initFeatIndex();
  const entries = await Promise.all(
    uuids.map(async (uuid) => {
      const doc = await fromUuid(uuid);
      if (!doc || state.cache.has(doc.uuid)) return state.cache.get(doc?.uuid);
      const normalized = normalizeEntry(doc);
      await hydrateEntry(doc, normalized);
      return normalized;
    })
  );
  return entries.filter(Boolean);
}

/**
 * Normalize a raw compendium-index entry to a `FeatEntry`.
 * @param {object} entry Raw index entry.
 * @returns {FeatEntry} Normalized entry.
 */
function normalizeEntry(entry) {
  return {
    uuid: entry.uuid,
    name: stripNoiseParenthetical(entry.name, { sourceBook: entry.system?.source?.book }),
    img: entry.img,
    subtype: entry.system?.type?.subtype ?? '',
    book: (entry.system?.source?.book ?? '').trim(),
    rules: entry.system?.source?.rules ?? 'unknown',
    prereqLevel: entry.system?.prerequisites?.level ?? null,
    repeatable: entry.system?.prerequisites?.repeatable === true,
    reqItems: [],
    actionBuckets: new Set(['passive']),
    hasASI: false,
    abilityIncreases: new Set(),
    grantsSpell: false,
    descriptionHtml: ''
  };
}

/**
 * Load the full feat document to fill activity/advancement-derived flags and enriched description.
 * @param {object} entry Raw index entry.
 * @param {FeatEntry} normalized Cached normalized entry, mutated in place.
 * @returns {Promise<void>} Resolves when the entry is hydrated.
 */
async function hydrateEntry(entry, normalized) {
  const doc = await fromUuid(entry.uuid);
  const activities = Object.values(doc?.system?.activities ?? {});
  const rawAdvancement = doc?.system?.advancement;
  const advancement = Array.isArray(rawAdvancement) ? rawAdvancement : rawAdvancement ? Array.from(rawAdvancement.values?.() ?? Object.values(rawAdvancement)) : [];
  normalized.actionBuckets = deriveActionBuckets(activities);
  normalized.hasASI = advancement.some((a) => a?.type === 'AbilityScoreImprovement');
  normalized.abilityIncreases = deriveAbilityIncreases(advancement);
  normalized.grantsSpell = deriveGrantsSpell(advancement, activities);
  normalized.reqItems = readItemPrereqs(doc);
  const raw = doc?.system?.description?.value ?? '';
  if (raw) normalized.descriptionHtml = await safeEnrichHTML(raw, { secrets: false });
}

/**
 * Reduce raw activities to combat-action buckets; empty / non-combat → `passive`.
 * @param {object[]} activities Raw activity sources.
 * @returns {Set<string>} Buckets in `ACTION_BUCKETS`.
 */
function deriveActionBuckets(activities) {
  const out = new Set();
  for (const act of activities) {
    const type = act?.activation?.type;
    if (type === 'action' || type === 'bonus' || type === 'reaction') out.add(type);
    else out.add('passive');
  }
  if (!out.size) out.add('passive');
  return out;
}

/**
 * Resolve which ability keys a feat's AbilityScoreImprovement advancements can raise (fixed bumps + assignable points on unlocked abilities).
 * @param {object[]} advancement Raw advancement entries.
 * @returns {Set<string>} Ability keys (str/dex/con/int/wis/cha).
 */
function deriveAbilityIncreases(advancement) {
  const out = new Set();
  const keys = Object.entries(CONFIG.DND5E.abilities ?? {})
    .filter(([, cfg]) => cfg.improvement !== false)
    .map(([key]) => key);
  for (const adv of advancement) {
    if (adv?.type !== 'AbilityScoreImprovement') continue;
    const cfg = adv.configuration ?? {};
    for (const [key, value] of Object.entries(cfg.fixed ?? {})) if (Number(value) > 0) out.add(key);
    if ((Number(cfg.points) || 0) > 0) {
      const locked = new Set(cfg.locked ?? []);
      for (const key of keys) if (!locked.has(key)) out.add(key);
    }
  }
  return out;
}

/**
 * True when the feat grants or chooses a spell, or any activity casts a spell.
 * @param {object[]} advancement Raw advancement entries.
 * @param {object[]} activities Raw activity sources.
 * @returns {boolean} True when a spell hookup is present.
 */
function deriveGrantsSpell(advancement, activities) {
  for (const adv of advancement) {
    if (adv?.type === 'ItemChoice' && adv?.itemType === 'spell') return true;
    if (adv?.type === 'ItemGrant') for (const item of adv.items ?? []) if (typeof item?.uuid === 'string' && item.uuid.includes('.spells.')) return true;
  }
  return activities.some((act) => act?.type === 'cast');
}

/**
 * @typedef {object} FeatChoice Locked feat choice behind an ItemChoice advancement.
 * @property {string} subtype Feat subtype the list is limited to, or empty for any.
 * @property {FeatEntry[]} suggested Pool entries, listed first.
 * @property {FeatEntry[]} preselected Picks made before the browser opened.
 * @property {Set<string>} picked Current pick uuids.
 * @property {Set<string>} taken Uuids the character gains elsewhere.
 */

/**
 * Feats a locked choice offers: indexed feats of its subtype plus its pool and current picks, minus non-repeatable feats gained elsewhere.
 * @param {FeatChoice} choice Locked choice.
 * @returns {FeatEntry[]} Offered entries.
 */
function choiceEntries({ subtype, suggested, preselected, picked, taken }) {
  const indexed = [...state.cache.values()].filter((entry) => !subtype || entry.subtype === subtype);
  const entries = new Set([...suggested, ...preselected.filter((entry) => picked.has(entry.uuid)), ...indexed]);
  return [...entries].filter((entry) => picked.has(entry.uuid) || entry.repeatable || !taken.has(entry.uuid));
}

/**
 * Build the feat-browser sub-tab context.
 * @param {object} args Context args.
 * @param {?object} [args.actor] Target actor in level-up mode.
 * @param {?object} [args.classDoc] Retained for future bias options.
 * @param {number} [args.characterLevel] Effective character level.
 * @param {?{advKey:string, level:number, label:string}} [args.scope] Active ASI scope.
 * @param {?string} [args.pickedUuid] Currently picked feat uuid.
 * @param {?object} [args.filters] Persisted filter state.
 * @param {?Set<string>} [args.identifiers] Projected item identifiers; item prerequisites are only checked when provided.
 * @param {?FeatChoice} [args.choice] Locked choice that limits the list; filters that can't narrow it are dropped.
 * @returns {object} Sub-tab context.
 */
export function buildFeatBrowserContext({ actor = null, classDoc = null, characterLevel = 1, scope = null, pickedUuid = null, filters = null, identifiers = null, choice = null } = {}) {
  void classDoc;
  const subtypeMap = CONFIG.DND5E.featureTypes?.feat?.subtypes ?? {};
  const activeSubtype = filters?.subtype ?? 'all';
  const activeRules = filters?.rules ?? 'all';
  const activeBook = filters?.book ?? 'all';
  const activeAction = filters?.action ?? 'all';
  const activeAbility = filters?.ability ?? 'all';
  const suggestedUuids = new Set(choice?.suggested.map((entry) => entry.uuid));
  const feats = [];
  const rulesSet = new Set();
  const bookSet = new Set();
  const subtypeSet = new Set();
  const actionSet = new Set();
  const abilitySet = new Set();
  for (const entry of choice ? choiceEntries(choice) : state.cache.values()) {
    const isPicked = choice ? choice.picked.has(entry.uuid) : pickedUuid && entry.uuid === pickedUuid;
    const qualifies = qualifiesForFeat(entry, { actor, characterLevel, identifiers });
    const levelGated = (entry.prereqLevel ?? 0) > characterLevel;
    const itemGated = !!identifiers && !itemPrereqsMet(entry.reqItems, identifiers);
    const prereqWarnings = [];
    if (levelGated) prereqWarnings.push(_loc('HEROMANCER.App.Advancements.FeatBrowser.PrereqLevelWarning', { level: entry.prereqLevel }));
    if (itemGated) prereqWarnings.push(_loc('HEROMANCER.App.Advancements.FeatBrowser.PrereqItemWarning', { items: formatItemPrereqs(entry.reqItems) }));
    const subtypeLabel = entry.subtype && subtypeMap[entry.subtype] ? _loc(subtypeMap[entry.subtype]) : '';
    const isPinned = compare.hasPin('feat', entry.uuid);
    feats.push({
      ...entry,
      actionBucketsStr: [...entry.actionBuckets].join(' '),
      subtypeLabel,
      prereqLabel: formatPrereqLabel(entry),
      prereqWarning: prereqWarnings.length ? game.i18n.getListFormatter().format(prereqWarnings) : null,
      qualifies,
      levelGated,
      itemGated,
      locked: (levelGated || itemGated) && !(choice && isPicked),
      isPicked,
      isSuggested: suggestedUuids.has(entry.uuid),
      isPinned,
      pinTooltip: _loc(isPinned ? 'HEROMANCER.Compare.Unpin' : 'HEROMANCER.Compare.Pin'),
      grantsSpellTooltip: entry.grantsSpell ? _loc('HEROMANCER.App.Advancements.FeatBrowser.GrantsSpellTooltip') : null,
      bookTooltip: entry.book ? bookLabel(entry.book) : null
    });
    if (entry.rules) rulesSet.add(entry.rules);
    if (entry.book) bookSet.add(entry.book);
    if (entry.subtype) subtypeSet.add(entry.subtype);
    for (const bucket of entry.actionBuckets) actionSet.add(bucket);
    for (const ability of entry.abilityIncreases) abilitySet.add(ability);
  }
  feats.sort((a, b) => b.isSuggested - a.isSuggested || a.name.localeCompare(b.name));
  const splits = (matches) => !choice || (feats.some(matches) && !feats.every(matches));
  const narrowing = (options, matches) => (options.some((option) => splits((feat) => matches(feat, option.value))) ? options : []);
  const showGrantsAsi = splits((feat) => feat.hasASI);
  const showGrantsSpell = splits((feat) => feat.grantsSpell);
  const supportsQualifying = !!actor && splits((feat) => feat.qualifies);
  const pinCount = compare.pinCount('feat');
  const subtypes = Object.entries(subtypeMap)
    .filter(([value]) => subtypeSet.has(value))
    .map(([value, label]) => ({ value, label: _loc(label).replace(/\s+feat$/i, ''), active: activeSubtype === value }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const rulesOptions = [...rulesSet].sort().map((rules) => ({ value: rules, label: rulesLabel(rules).replace(/\s+ruleset$/i, ''), selected: activeRules === rules }));
  const bookOptions = [...bookSet].sort().map((book) => ({ value: book, label: book, tooltip: bookLabel(book), selected: activeBook === book }));
  const actionOptions = ['action', 'bonus', 'reaction', 'passive']
    .filter((bucket) => actionSet.has(bucket))
    .map((bucket) => ({ value: bucket, label: _loc(`HEROMANCER.App.Advancements.FeatBrowser.action-${bucket}`), selected: activeAction === bucket }));
  const abilityOptions = Object.entries(CONFIG.DND5E.abilities ?? {})
    .filter(([key]) => abilitySet.has(key))
    .map(([key, cfg]) => ({ value: key, label: _loc(cfg.abbreviation).toUpperCase(), selected: activeAbility === key }));
  return {
    hasFeats: feats.length > 0,
    scope,
    pickedUuid: pickedUuid ?? null,
    supportsQualifying,
    showGrantsAsi,
    showGrantsSpell,
    showGrants: showGrantsAsi || showGrantsSpell || supportsQualifying,
    subtypes: choice?.subtype ? [] : narrowing(subtypes, (feat, subtype) => feat.subtype === subtype),
    rulesOptions: narrowing(rulesOptions, (feat, rules) => feat.rules === rules),
    bookOptions: narrowing(bookOptions, (feat, book) => feat.book === book),
    actionOptions: narrowing(actionOptions, (feat, action) => feat.actionBuckets.has(action)),
    abilityOptions: narrowing(abilityOptions, (feat, ability) => feat.abilityIncreases.has(ability)),
    feats,
    filters: filters ?? { search: '', subtype: 'all', rules: 'all', book: 'all', action: 'all', ability: 'all', qualify: false, grantsAsi: false, grantsSpell: false },
    allFilterActive: activeSubtype === 'all',
    allRulesActive: activeRules === 'all',
    allBookActive: activeBook === 'all',
    allActionActive: activeAction === 'all',
    allAbilityActive: activeAbility === 'all',
    compare: { pinCount, canCompare: pinCount >= 2, compareLabel: _loc('HEROMANCER.Compare.Open', { count: pinCount }) }
  };
}

/**
 * Check level, item (when identifiers are supplied), and repeatable prerequisites.
 * @param {FeatEntry} entry Feat entry.
 * @param {{actor:?object, characterLevel:number, identifiers:?Set<string>}} ctx Qualification context.
 * @returns {boolean} True when qualifies.
 */
function qualifiesForFeat(entry, { actor, characterLevel, identifiers }) {
  const level = entry.prereqLevel ?? 0;
  if (level > characterLevel) return false;
  if (identifiers && !itemPrereqsMet(entry.reqItems, identifiers)) return false;
  if (!actor) return true;
  if (!entry.repeatable && actor.sourcedItems?.get(entry.uuid)?.size) return false;
  return true;
}

/**
 * Format a feat's prereq line combining level, item, and repeatable flags.
 * @param {FeatEntry} entry Feat entry.
 * @returns {?string} Prereq summary line.
 */
function formatPrereqLabel(entry) {
  const parts = [];
  if (entry.prereqLevel) parts.push(_loc('DND5E.LevelNumber', { level: entry.prereqLevel }));
  if (entry.reqItems.length) parts.push(formatItemPrereqs(entry.reqItems));
  if (entry.repeatable) parts.push(_loc('HEROMANCER.App.Advancements.FeatBrowser.PrereqRepeatable'));
  return parts.length ? parts.join(' · ') : null;
}

/**
 * Localize a rules-edition code into a display label.
 * @param {string} rules `2014`/`2024`/`unknown`.
 * @returns {string} Localized label.
 */
function rulesLabel(rules) {
  if (rules === '2014' || rules === '2024') return _loc(`HEROMANCER.LevelUp.Source.rules-${rules}`);
  return _loc('HEROMANCER.LevelUp.Source.rules-unknown');
}

/**
 * Expand a source-book code to its full title via dnd5e's registry; falls back to the code.
 * @param {string} book Source book code.
 * @returns {string} Full title or the code.
 */
function bookLabel(book) {
  return CONFIG.DND5E.sourceBooks?.[book] ?? book;
}

/**
 * Read a feat document's item prerequisites as leaf identifiers (any `type:` prefix stripped).
 * @param {?object} doc Feat document.
 * @returns {string[]} Required item identifiers; empty when ungated.
 */
export function readItemPrereqs(doc) {
  const items = doc?.system?.prerequisites?.items;
  if (!items?.size) return [];
  return [...items].map((id) => (typeof id === 'string' && id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id));
}

/**
 * True when no item prerequisite exists or any required identifier is present (disjunction, matching dnd5e).
 * @param {string[]} reqItems Required item identifiers.
 * @param {Set<string>} identifiers Owned or projected identifiers.
 * @returns {boolean} True when satisfied.
 */
export function itemPrereqsMet(reqItems, identifiers) {
  return !reqItems.length || reqItems.some((id) => identifiers.has(id));
}

/**
 * Join required item names as a localized "or" list via the dnd5e item registry.
 * @param {string[]} reqItems Required item identifiers.
 * @returns {string} Display list.
 */
export function formatItemPrereqs(reqItems) {
  return game.i18n.getListFormatter({ type: 'disjunction' }).format(reqItems.map((id) => dnd5e.registry.items.get(id)?.name ?? id));
}
