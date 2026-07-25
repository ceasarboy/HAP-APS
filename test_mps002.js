const db = require('./src/engine/db');
const scheduler = require('./src/engine/scheduler');

scheduler.scheduleAll({strategies:['forward']}).then(r => {
  const scheds = r.plans.forward.schedules;
  // 只看MPS-002
  const mps002 = scheds.filter(s => s.mpsCode === 'MPS-002');
  const byProc = {};
  mps002.forEach(i => { if(!byProc[i.processName]) byProc[i.processName] = []; byProc[i.processName].push(i); });
  console.log('\n--- MPS-002 ---');
  for (const [proc, items] of Object.entries(byProc)) {
    const totalQty = items.reduce((sum, i) => sum + i.dailyQty, 0);
    const details = items.sort((a,b) => a.date.localeCompare(b.date)).map(i => `${i.date}:${i.dailyQty}`).join(', ');
    console.log(`  ${proc}: 总量=${totalQty}, ${details}`);
  }
  process.exit(0);
}).catch(e => { console.error(e); process.exit(1); });
