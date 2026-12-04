import { MODULE } from '../constants.mjs';

/**
 * Get or create the unlocked world compendium that stores custom backgrounds.
 * @returns {Promise<object>} The pack collection.
 */
async function ensureCustomPack() {
  let pack = game.packs.get(MODULE.CUSTOM_PACK);
  if (!pack) {
    pack = await foundry.documents.collections.CompendiumCollection.createCompendium({
      type: 'Item',
      label: _loc('HEROMANCER.App.Identity.CustomBackground.PackLabel'),
      name: 'hero-mancer-2'
    });
  }
  if (pack.locked) await pack.configure({ locked: false });
  return pack;
}

/**
 * Get or create the custom-backgrounds folder inside the pack.
 * @param {object} pack Target pack collection.
 * @returns {Promise<string>} Folder id.
 */
async function ensureCustomFolder(pack) {
  const name = _loc('HEROMANCER.App.Identity.CustomBackground.FolderName');
  const existing = pack.folders.find((f) => f.name === name);
  if (existing) return existing.id;
  const folder = await Folder.create({ name, type: 'Item' }, { pack: pack.collection });
  return folder.id;
}

/**
 * Write a background item into the custom pack. Requires GM permissions.
 * @param {object} itemData Background item data without a folder.
 * @returns {Promise<Item>} Created Background Item.
 */
async function writeCustomBackground(itemData) {
  const pack = await ensureCustomPack();
  const folder = await ensureCustomFolder(pack);
  return Item.implementation.create({ ...itemData, folder }, { pack: pack.collection });
}

/**
 * Create a custom background in the world pack, relaying through the active GM when the current user cannot write compendiums.
 * @param {object} itemData Background item data without a folder.
 * @returns {Promise<?Item>} Created Background Item, or null when no GM could create it.
 */
export async function createCustomBackground(itemData) {
  if (game.user.isGM) return writeCustomBackground(itemData);
  if (!ATLAS.primaryGM) {
    ui.notifications.warn('HEROMANCER.App.Identity.CustomBackground.NoGM', { localize: true });
    return null;
  }
  let uuid = null;
  try {
    uuid = await ATLAS.primaryGM.query(`${MODULE.ID}.createCustomBackground`, itemData, { timeout: 30000 });
  } catch (err) {
    ATLAS.log(1, 'custom background query failed:', err);
  }
  const item = uuid ? await fromUuid(uuid) : null;
  if (!item) ui.notifications.error('HEROMANCER.App.Identity.CustomBackground.Failed', { localize: true });
  return item;
}

/**
 * Register the GM-side query that creates a custom background on a player's behalf.
 * @returns {void}
 */
export function registerCustomBackgroundQuery() {
  CONFIG.queries[`${MODULE.ID}.createCustomBackground`] = async (itemData) => (await writeCustomBackground(itemData)).uuid;
}
