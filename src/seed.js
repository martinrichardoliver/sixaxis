// Demo data for the pilot corridor: Benguet -> Metro Manila.
// All prices and volumes are PLACEHOLDERS, not researched data.

const CROPS = [
  // name, local name, market price grade A (₱/kg, placeholder)
  ['Cabbage', 'Repolyo', 48],
  ['Carrots', 'Karot', 70],
  ['Potatoes', 'Patatas', 75],
  ['Onions', 'Sibuyas', 120],
  ['Tomatoes', 'Kamatis', 60],
  ['Eggplant', 'Talong', 65],
  ['Calamansi', 'Kalamansi', 80],
];

const SUPPLIERS = [
  // name, coop, lat, lng, phone
  ['Mang Ramon Bayan', 'La Trinidad Vegetable Growers Coop', 16.4590, 120.5880, '09170000001'],
  ['Aling Rosa Dumalo', 'La Trinidad Vegetable Growers Coop', 16.4710, 120.5950, '09170000002'],
  ['Ka Pedring Lagman', null, 16.6950, 120.8340, '09170000003'],        // Buguias
  ['Liza Pagal', 'Atok Highland Farmers Assn', 16.5830, 120.6990, '09170000004'], // Atok
  ['Benjie Cayabyab', null, 16.3790, 120.6400, '09170000005'],          // Tuba
  ['Josefa Tindaan', 'Atok Highland Farmers Assn', 16.6100, 120.7200, '09170000006'], // new supplier
];

const BUYERS = [
  ['Lutong Bahay Carinderia', 'carinderia', 14.6507, 121.0494, '09180000001'],   // QC
  ['Kusina ni Ate Mel', 'restaurant', 14.5547, 121.0244, '09180000002'],         // Makati
  ['Sari-Sari ni Aling Nena', 'sari-sari', 14.6760, 121.0437, '09180000003'],    // QC
  ['FreshBox Online Resellers', 'reseller', 14.5764, 121.0851, '09180000004'],    // Pasig
  ['Canteen ng Barangay 143', 'canteen', 14.6042, 120.9822, '09180000005'],      // Manila
];

export function seed(platform) {
  const p = platform;
  return p.tx(() => {
    const today = p.today();
    p.createUser({ role: 'admin', name: 'Ops Lead (Admin)' });

    const crops = CROPS.map(([name, local, price]) => {
      const id = p.createCrop(name, local);
      // Seven days of placeholder "DA price monitoring" history.
      for (let i = 7; i >= 0; i--) {
        const wobble = 1 + Math.sin(id * 3 + i) * 0.03;
        const date = new Date(`${today}T00:00:00Z`);
        date.setUTCDate(date.getUTCDate() - i);
        const d = date.toISOString().slice(0, 10);
        p.setMarketPrice(id, 'A', d, price * wobble, 'seed (placeholder)');
        p.setMarketPrice(id, 'B', d, price * 0.75 * wobble, 'seed (placeholder)');
      }
      return { id, name, price };
    });

    const suppliers = SUPPLIERS.map(([name, coop, lat, lng, phone]) =>
      p.createUser({ role: 'supplier', name, area: 'Benguet', lat, lng, phone, coop }));
    let referrer = null;
    const buyers = BUYERS.map(([name, type, lat, lng, phone], i) => {
      const b = p.createUser({ role: 'buyer', name, businessType: type, area: 'Metro Manila', lat, lng, phone, referredBy: i === 4 ? referrer : null });
      if (i === 0) referrer = b.id;
      return b;
    });
    p.createUser({ role: 'driver', name: 'Byahero Tonyo (contracted)', businessType: 'contracted', area: 'Benguet', phone: '09190000001' });
    p.createUser({ role: 'driver', name: 'Byahero Lito (contracted)', businessType: 'contracted', area: 'Benguet', phone: '09190000002' });
    p.createUser({ role: 'driver', name: 'Jun Pasabuy (independent)', businessType: 'pasabuy', area: 'Metro Manila', phone: '09190000003' });

    // Seed the penalty reserve (₱200,000 in the budget).
    p.transfer('ext:capital', 'reserve', 200000, 'reserve_seed', { memo: 'Penalty reserve seed (budget line)' });

    // Listings: each supplier lists 3-4 crops, asks within ±12% of the market price.
    const rnd = mulberry32(42);
    suppliers.forEach((s, si) => {
      crops.forEach((c, ci) => {
        if ((si + ci) % 2 === 1 && si !== 5) return;
        if (si === 5 && ci > 2) return;
        const grade = (si + ci) % 5 === 0 ? 'B' : 'A';
        const base = grade === 'A' ? c.price : c.price * 0.75;
        const ask = Math.round(base * 0.7 * (0.92 + rnd() * 0.2)); // farm-gate asks sit below wholesale
        const qty = 100 * Math.round(3 + rnd() * 12);
        p.createListing(s.id, { cropId: c.id, grade, qtyKg: qty, askPrice: ask, harvestDate: today, haggleFloor: Math.round(ask * 0.9), shelfDays: 10 });
      });
    });

    p.computeReferencePrices(today);
    p.generateTrips();
    return { crops: crops.length, suppliers: suppliers.length, buyers: buyers.length };
  });
}

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
