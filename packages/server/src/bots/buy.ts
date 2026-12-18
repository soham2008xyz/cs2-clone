import { getWeapon, type TeamId } from '@cs2d/shared';

/** Guns a bot considers, best first: the team's rifle, then its smg. */
const teamGuns = (team: TeamId): string[] => (team === 'T' ? ['ak47', 'mac10'] : ['m4a4', 'mp9']);

/** The gun to buy: the best affordable one, unless it would not beat the primary already held. */
function weaponToBuy(money: number, team: TeamId, heldPrimary: string | null): string | null {
  const heldPrice = heldPrimary ? getWeapon(heldPrimary).price : 0;
  for (const id of teamGuns(team)) {
    const price = getWeapon(id).price;
    if (money >= price) return price > heldPrice ? id : null;
  }
  // a deagle is a pistol upgrade, pointless next to any primary
  return !heldPrimary && money >= getWeapon('deagle').price ? 'deagle' : null;
}

/**
 * A reasonable human-like buy order. The room validates money/team/ownership
 * on every purchase, so this is just a wishlist — items the bot can't afford
 * or isn't allowed are silently skipped by Room.handleBuy. Only smokes and
 * flashes are on it: those are the grenades bots throw.
 */
export function decideBotBuys(money: number, team: TeamId, hasKit: boolean, heldPrimary: string | null = null): string[] {
  const wishlist: string[] = [];
  const weapon = weaponToBuy(money, team, heldPrimary);
  if (weapon) wishlist.push(weapon);

  wishlist.push('kevlar', 'helmet'); // helmet requires armor, so it must follow kevlar
  if (team === 'CT' && !hasKit) wishlist.push('kit');
  wishlist.push('smoke', 'flash');
  return wishlist;
}
