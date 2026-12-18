// SMS fallback for farmers with low data or digital literacy.
// Commands (case-insensitive):
//   PRICE <crop> [A|B]                 today's net price per kg
//   LIST <crop> <A|B> <kg> <price> [harvest YYYY-MM-DD]
//   PICKUPS                            open pickups for this farmer
//   HELP

import { AppError } from './platform.js';

const HELP = 'Commands: PRICE <crop> [A|B] | LIST <crop> <A|B> <kg> <price> [YYYY-MM-DD] | PICKUPS | HELP';

export function handleSms(platform, from, text) {
  const user = platform.userByPhone(String(from || '').trim());
  if (!user) return 'Number not registered. Ask your co-op leader or field coordinator to sign you up.';
  const parts = String(text || '').trim().split(/\s+/);
  const cmd = (parts.shift() || '').toUpperCase();

  try {
    if (cmd === 'PRICE') {
      const [cropName, grade = 'A'] = parts;
      const crop = cropName && platform.cropByName(cropName);
      if (!crop) return `Unknown crop. Crops: ${platform.crops().map((c) => c.name).join(', ')}`;
      const row = platform.priceBoard().find((r) => r.crop_id === crop.id && r.grade === grade.toUpperCase());
      if (!row) return `No price yet for ${crop.name} grade ${grade}.`;
      return `${crop.name} ${row.grade} today: you get P${row.farmer}/kg net. Buyers pay P${row.buyer}/kg incl. transport and fee.`;
    }
    if (cmd === 'LIST') {
      if (user.role !== 'supplier') return 'Only suppliers can list produce.';
      const [cropName, grade, kg, price, harvest] = parts;
      const crop = cropName && platform.cropByName(cropName);
      if (!crop || !grade || !kg || !price) return 'Format: LIST <crop> <A|B> <kg> <price> [YYYY-MM-DD]';
      const l = platform.createListing(user.id, { cropId: crop.id, grade: grade.toUpperCase(), qtyKg: Number(kg), askPrice: Number(price), harvestDate: harvest });
      return `Listed #${l.id}: ${l.qty_kg} kg ${crop.name} ${l.grade} at P${l.ask_price}/kg, harvest ${l.harvest_date}.`;
    }
    if (cmd === 'PICKUPS') {
      const open = platform.assignments({ supplierId: user.id, status: ['assigned', 'picked_up'] });
      if (!open.length) return 'No open pickups.';
      return open.slice(0, 5).map((a) => `#${a.id} ${a.qty_kg}kg ${a.crop} due ${a.due_date}`).join('; ');
    }
    return HELP;
  } catch (e) {
    if (e instanceof AppError) return `Error: ${e.message}`;
    throw e;
  }
}
