import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { transformWithEsbuild } from 'vite';
import React from 'react';
import { create, act } from 'react-test-renderer';

process.env.TZ = 'Asia/Taipei';
const source = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
const { code } = await transformWithEsbuild(source, 'App.jsx', { loader: 'jsx', jsx: 'transform' });
const generated = resolve('node_modules/.cache/timeclock-test/App.mjs');
await fs.mkdir(resolve('node_modules/.cache/timeclock-test'), { recursive: true });
await fs.copyFile(new URL('../src/startupSnapshot.js', import.meta.url), resolve('node_modules/.cache/timeclock-test/startupSnapshot.js'));
await fs.copyFile(new URL('../src/reportPdf.js', import.meta.url), resolve('node_modules/.cache/timeclock-test/reportPdf.js'));
await fs.writeFile(generated, code);
const { default: App, SalaryPanel, salaryEffectiveRecord, salaryHoursOf, salaryCalc, computeMonthRows } = await import(pathToFileURL(generated));
const { visibleDeclarationSnapshot, isCurrentEmployee, buildDeclarationSnapshot } = await import(pathToFileURL(generated));
const emp = { id: 'test', name: 'Test', status: 'active' };

test('封存員工從薪資、列印與申報快照過濾，舊固定申報資料保留不變',async()=>{
  const archived={id:'archive-fixture',name:'Archived Fixture',status:'archived'};
  const pending={id:'pending-fixture',name:'Pending Fixture',status:'pending'};
  assert.equal(isCurrentEmployee({...emp,status:undefined}),true);
  assert.equal(isCurrentEmployee(archived),false);
  const snapshot={generatedAt:1000,emps:{test:{name:'Test',rec:{netRounded:123}},'archive-fixture':{name:'Archived Fixture',rec:{netRounded:456}}}};
  const filtered=visibleDeclarationSnapshot(snapshot,[emp,archived,pending]);
  assert.deepEqual(Object.keys(filtered.emps),[emp.id]);
  assert.equal(snapshot.emps[archived.id].rec.netRounded,456);
  let view;
  await act(async()=>{view=create(React.createElement(SalaryPanel,{employees:[emp,archived,pending],punches:[],holidays:{},salary:{},otMultiplier:2}));});
  assert.doesNotMatch(JSON.stringify(view.toJSON()),/Archived Fixture|Pending Fixture/);
  await act(async()=>view.unmount());
  const generatedSnap=buildDeclarationSnapshot([emp,archived,pending],Object.fromEntries([emp,archived,pending].map(e=>[e.id,{defaults:{position:'月薪'}}])),[],2026,10,2,{});
  assert.deepEqual(Object.keys(generatedSnap.emps),[emp.id]);
});
const date = new Date();
const year = date.getFullYear(), month = date.getMonth() + 1;
const ym = `${year}-${String(month).padStart(2, '0')}`;
const key = day => `${ym}-${String(day).padStart(2, '0')}`;
const punches = (day, hours, employeeId = emp.id) => [
  { id: `${day}-in`, employeeId, type: 'in', ts: new Date(year, month - 1, day, 8).getTime() },
  { id: `${day}-out`, employeeId, type: 'out', ts: new Date(year, month - 1, day, 8 + hours).getTime() },
];
const holidays = { [key(1)]: false, [key(2)]: false };
const salary = { test: { [ym]: { position: '', workHours: 46.5, otHours: 99, hourlyRate: 200, otRate: 300, specialBonus: 500, advance: 100 } } };
const props = { employees: [emp], punches: punches(1, 8), holidays, otMultiplier: 2, salary, onSaveSalary: async () => {} };
const input = (view, label) => view.root.findByProps({ 'aria-label': label });
const button = (view, text) => view.root.findAllByType('button').find(b => String(b.props.children).includes(text));
// 列印總表：先按「列印總表」打開選人，再按「列印所選」（預設全選）
const printSummary = async (view) => {
  await act(async () => { button(view, '列印總表').props.onClick(); });
  await act(async () => { await button(view, '列印所選').props.onClick(); });
};

test('舊結算工時忽略；補登、刪除、空月份均採最新考勤，金額設定保留', () => {
  const before = JSON.stringify(salary);
  for (const [rows, work, ot] of [[punches(1, 8), 8, 0], [[...punches(1, 10), ...punches(2, 4)], 12, 2], [[], 0, 0]]) {
    const rec = salaryEffectiveRecord(emp, salary, rows, year, month, 2, holidays);
    assert.equal(rec.workHours, work); assert.equal(rec.otHours, ot);
    assert.equal(rec.specialBonus, 500); assert.equal(rec.advance, 100);
  }
  assert.equal(JSON.stringify(salary), before);
});

test('假日、加班分列與考勤加權合計一致，不重複乘倍率', () => {
  const rows = [...punches(1, 10), ...punches(2, 4)];
  const overrides = { ...holidays, [key(2)]: true };
  const h = salaryHoursOf(emp, rows, year, month, 2, overrides);
  assert.deepEqual(h, { work: 16, ot: 2 });
  assert.equal(computeMonthRows(emp, rows, year, month, 2, overrides).reduce((n, r) => n + r.displayMin, 0) / 60, h.work + h.ot * 2);
  assert.equal(salaryCalc({ workHours: h.work, otHours: h.ot, hourlyRate: 200, otRate: 300 }).gross, 3800);
});

test('應發金額四捨五入到整數：半小時加班×單數加班時薪不出現小數，備註不變', () => {
  // 10×196＋1.5×263＝2354.5 → 2355；備註原本 2254.5 進位也是 2300
  assert.deepEqual(salaryCalc({ workHours: 10, hourlyRate: 196, otHours: 1.5, otRate: 263, laborIns: 100 }), { gross: 2355, net: 2255, netRounded: 2300 });
});

test('月薪與舊站長資料固定 1／0；不同員工及月份互不混用', () => {
  for (const position of ['月薪', '站長']) {
    const s = { test: { [ym]: { position, workHours: 77, otHours: 88, hourlyRate: 30000 } } };
    const rec = salaryEffectiveRecord(emp, s, punches(1, 10), year, month, 2, holidays);
    assert.equal(rec.workHours, 1); assert.equal(rec.otHours, 0); assert.equal(salaryCalc(rec).gross, 30000);
  }
  assert.deepEqual(salaryHoursOf(emp, punches(1, 8, 'other'), year, month, 2, holidays), { work: 0, ot: 0 });
  const next = new Date(year, month, 1);
  assert.deepEqual(salaryHoursOf(emp, punches(1, 8), next.getFullYear(), next.getMonth() + 1, 2, {}), { work: 0, ot: 0 });
});

test('薪資頁即時跟隨考勤，保留未存獎金，工時唯讀且無帶入按鈕', async () => {
  let view;
  await act(async () => { view = create(React.createElement(SalaryPanel, props)); });
  assert.equal(input(view, '工作時數').props.value, 8);
  await act(async () => { input(view, '特別獎金').props.onChange({ target: { value: '777' } }); });
  const originalInput = input(view, '特別獎金');
  await act(async () => { view.update(React.createElement(SalaryPanel, { ...props, punches: punches(1, 10), salary: JSON.parse(JSON.stringify(salary)) })); });
  assert.equal(input(view, '工作時數').props.value, 8);
  assert.equal(input(view, '加班時數').props.value, 2);
  assert.equal(input(view, '特別獎金').props.value, '777');
  assert.equal(input(view, '特別獎金'), originalInput);
  assert.equal(input(view, '工作時數').props.readOnly, true);
  assert.equal(button(view, '點我帶入'), undefined);
  await act(async () => { view.update(React.createElement(SalaryPanel, { ...props, punches: [], holidays })); });
  assert.equal(input(view, '工作時數').props.value, 0);
  assert.equal(input(view, '特別獎金').props.value, '777');
  await act(async () => { view.unmount(); });
});

test('儲存不固定工時、連點只送一次；列印／CSV使用最新考勤', async () => {
  let view, resolveSave, saved, calls = 0, html = '', csvBlob;
  const changed = { ...props, punches: punches(1, 10), onSaveSalary: (...args) => { calls++; saved = args; return new Promise(r => { resolveSave = r; }); } };
  await act(async () => { view = create(React.createElement(SalaryPanel, changed)); });
  const save = button(view, '儲存').props.onClick;
  let pending;
  act(() => { pending = save(); save(); });
  assert.equal(calls, 1); assert.equal(saved[2].workHours, null); assert.equal(saved[2].otHours, null);
  assert.equal(view.root.findByType('fieldset').props.disabled, true);
  await act(async () => { resolveSave(); await pending; });
  // 報表改在頁內全螢幕覆蓋層（iframe srcdoc）顯示，避免手機 Safari 開新分頁後無法返回
  const el = () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } });
  global.document = { createElement: el, body: { style: {}, appendChild() {} } };
  // 列印前會重新讀洗車紀錄表（試算表直接填的），洗車獎金要用讀到的最新資料
  global.window = { storage: { getCarwash: async () => ({ rate: 8, units: { test: { 1: 10, 2: 5.5 } } }) } };
  await printSummary(view);
  assert.match(html, /<th>洗車獎金<\/th><td>124<\/td>/); // (10+5.5)×8
  assert.match(html, /<th>工作時數<\/th><td>8<\/td>/);
  assert.match(html, /<th>加班時數<\/th><td>2<\/td>/);
  const oldCreate = URL.createObjectURL, oldRevoke = URL.revokeObjectURL;
  URL.createObjectURL = blob => { csvBlob = blob; return 'blob:test'; }; URL.revokeObjectURL = () => {};
  global.document = { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {}, removeChild() {} } };
  try { await act(async () => { await button(view, '匯出總表').props.onClick(); }); assert.match(await csvBlob.text(), /1,Test,,8,200,2,300/); }
  finally { URL.createObjectURL = oldCreate; URL.revokeObjectURL = oldRevoke; await act(async () => view.unmount()); }
});

test('列印總表頁尾：總薪資＝備註合計，1000／500／100 張數每人分開換再加總', async () => {
  const a = { id: 'a', name: 'A', status: 'active' }, b = { id: 'b', name: 'B', status: 'active' };
  const s = { a: { [ym]: { position: '月薪', hourlyRate: 1500 } }, b: { [ym]: { position: '月薪', hourlyRate: 1500 } } };
  let html = '', view;
  global.window = { storage: { getCarwash: async () => ({ rate: 8, units: { a: {} } }) } };
  global.document = { createElement: () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } }), body: { style: {}, appendChild() {} } };
  await act(async () => { view = create(React.createElement(SalaryPanel, { ...props, employees: [a, b], punches: [], salary: s })); });
  await printSummary(view);
  // 兩人各 1500：每人 1000×1＋500×1，合計 1000×2、500×2（不是整筆 3000 換成 1000×3）
  assert.match(html, /<td>3,000<\/td><td>2 張<\/td><td>2 張<\/td><td>0 張<\/td>/);
  await act(async () => view.unmount());
});

test('列印總表先選人再印：只印所選的人，頁尾合計只算他們；洗車只帶入獎金，不加印洗車台數', async () => {
  const a = { id: 'a', name: 'A', status: 'active' }, b = { id: 'b', name: 'B', status: 'active' };
  const s = { a: { [ym]: { position: '月薪', hourlyRate: 1500 } }, b: { [ym]: { position: '月薪', hourlyRate: 1500 } } };
  let html = '', view;
  global.window = { storage: { getCarwash: async () => ({ rate: 8, units: { b: { 1: 2 }, a: { 1: 1.5, 16: 1 } }, sales: { 1: { '早': { 80: 2 } } } }) } };
  global.document = { createElement: () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } }), body: { style: {}, appendChild() {} } };
  const chip = (name) => view.root.findAllByType('button').find(x => x.props.children === name);
  await act(async () => { view = create(React.createElement(SalaryPanel, { ...props, employees: [a, b], punches: [], salary: s })); });
  await act(async () => { button(view, '列印總表').props.onClick(); });
  assert.equal(html, ''); // 先選人，還沒印
  assert.ok(button(view, '列印所選（2 人）')); // 預設全選
  await act(async () => { chip('全不選').props.onClick(); });
  assert.equal(button(view, '列印所選').props.disabled, true);
  await act(async () => { chip('A').props.onClick(); });
  await act(async () => { await button(view, '列印所選（1 人）').props.onClick(); });
  assert.equal(html.match(/class="page"/g).length, 1); // 只有薪資表
  assert.match(html, /<th>姓名<\/th><td>A<\/td>/);
  assert.doesNotMatch(html, /<th>姓名<\/th><td>B<\/td>/);
  assert.match(html, /<th>洗車獎金<\/th><td>20<\/td>/); // (1.5+1)×8
  assert.doesNotMatch(html, /class="cw"|class="name"/); // 沒有洗車台數表
  assert.match(html, /<td>1,600<\/td><td>1 張<\/td><td>1 張<\/td><td>1 張<\/td>/); // 只算 A：1520 進位 1600
  await act(async () => { chip('全選').props.onClick(); });
  assert.ok(button(view, '列印所選（2 人）'));
  await act(async () => view.unmount());
});

test('薪資寫入成功前不報成功，失敗不覆蓋原資料，可重試', async () => {
  let resolveWrite, rejectWrite, view;
  global.window = { storage: {
    getAll: async () => ({ employees: JSON.stringify([emp]), punches: '[]', holidays: '{}', companyLocation: null, otMultiplier: '2', salary: JSON.stringify(salary), declaration: '{}', salaryVisible: null }),
    get: async () => ({ value: JSON.stringify({ id: 'admin', type: 'admin', token: 'fixture-token' }) }),
    setAdminToken() {}, adminLogout: async () => {},
    set: () => new Promise((res, rej) => { resolveWrite = res; rejectWrite = rej; }),
  } };
  await act(async () => { view = create(React.createElement(App)); });
  const admin = () => view.root.find(n => typeof n.type === 'function' && n.type.name === 'AdminView');
  let pending;
  act(() => { pending = admin().props.onSaveSalary(emp.id, ym, { workHours: null, specialBonus: 888 }, {}); });
  assert.equal(admin().props.salary.test[ym].specialBonus, 500);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /已儲存薪資/);
  await act(async () => { rejectWrite(new Error('offline')); await pending; });
  assert.equal(admin().props.salary.test[ym].specialBonus, 500);
  assert.match(JSON.stringify(view.toJSON()), /薪資儲存失敗/);
  act(() => { pending = admin().props.onSaveSalary(emp.id, ym, { workHours: null, specialBonus: 888 }, {}); });
  await act(async () => { resolveWrite(); await pending; });
  assert.equal(admin().props.salary.test[ym].specialBonus, 888);
  assert.match(JSON.stringify(view.toJSON()), /已儲存薪資/);
  await act(async () => view.unmount());
});

test('申報：月薪人員固定月休 8 天、連續上班不超過 6 天，有洗車獎金且職務加級 5000', async () => {
  const { buildMonthlySchedule, buildDeclarationSnapshot } = await import(pathToFileURL(generated));
  for (const dim of [28, 29, 30, 31]) {
    for (const realDays of [[], [21, 23, 24, 25, 26, 27, 29, 30, 31].filter(d => d <= dim), Array.from({ length: dim }, (_, i) => i + 1)]) {
      const days = buildMonthlySchedule(realDays.map(day => ({ day })), dim, 8, 6);
      assert.equal(dim - days.length, 8, `${dim} 天月份應休 8 天`);
      let run = 0;
      for (let d = 1; d <= dim; d++) { run = days.includes(d) ? run + 1 : 0; assert.ok(run <= 6, `${dim} 天月份第 ${d} 天連上 ${run} 天`); }
    }
  }
  const chief = { id: 'c1', name: 'Chief', status: 'active' };
  const rows = [21, 23, 24].flatMap(d => [
    { id: `${d}i`, employeeId: 'c1', type: 'in', ts: new Date(2026, 6, d, 8).getTime() },
    { id: `${d}o`, employeeId: 'c1', type: 'out', ts: new Date(2026, 6, d, 18).getTime() },
  ]);
  const snap = buildDeclarationSnapshot([chief], { c1: { defaults: { position: '月薪', hourlyRate: 30000 } } }, rows, 2026, 7, 2, {});
  const r = snap.emps.c1;
  assert.equal(r.chief, true);
  assert.equal(r.days.length, 31 - 8);
  assert.ok(r.rec.carWash >= 600 && r.rec.carWash <= 1000);
  assert.equal(r.rec.dutyAllowance, 5000);
  assert.equal(r.days.find(d => d.day === 21).in, '08:00'); // 有真實打卡的日子用真實時間
});

test('匯出指定人員／月份：只讀已固定快照，人員×月份成欄，未固定顯示未產生', async () => {
  const { printDeclarationSelection } = await import(pathToFileURL(generated));
  let html = '';
  global.document = { createElement: () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } }), body: { style: {}, appendChild() {} } };
  const rec = { position: '', workHours: 160, hourlyRate: 196, carWash: 700, laborIns: 758, healthIns: 470 };
  const declaration = { '2026-07': { emps: { a: { name: '甲', rec } } }, '2026-08': { emps: { a: { name: '甲', rec: { ...rec, workHours: 150 } } } } };
  const before = JSON.stringify(declaration);
  printDeclarationSelection(declaration, [{ id: 'a', name: '甲' }], 2026, [7, 8, 9]);
  assert.equal(JSON.stringify(declaration), before);
  assert.match(html, /<th>月份<\/th><td>7 月<\/td><td>8 月<\/td><td>9 月<\/td>/);
  assert.match(html, /<th>工作時數<\/th><td>160<\/td><td>150<\/td>/);
  assert.match(html, /未產生/);
  assert.match(html, /A4 landscape/);
});

test('實際勞健保：9 月起採公告金額，之前月份不受影響；管理員之後存的優先；未列名者不變', async () => {
  const e1 = { id: 'x1', name: '劉祐寧', status: 'active' };
  const sep = salaryEffectiveRecord(e1, {}, [], 2026, 9, 2, {});
  assert.equal(sep.laborIns, 1002); assert.equal(sep.healthIns, 470);
  const oct = salaryEffectiveRecord(e1, {}, [], 2026, 10, 2, {});
  assert.equal(oct.laborIns, 1002);
  const aug = salaryEffectiveRecord(e1, {}, [], 2026, 8, 2, {});
  assert.equal(aug.laborIns, 758);
  const saved8 = { x1: { '2026-08': { laborIns: 800, healthIns: 400 } } };
  assert.equal(salaryEffectiveRecord(e1, saved8, [], 2026, 9, 2, {}).laborIns, 1002);
  const saved10 = { x1: { '2026-10': { laborIns: 1100, healthIns: 500 } } };
  assert.equal(salaryEffectiveRecord(e1, saved10, [], 2026, 11, 2, {}).laborIns, 1100);
  const zhang = salaryEffectiveRecord({ id: 'z', name: '張清清', status: 'active' }, {}, [], 2026, 9, 2, {});
  assert.notEqual(zhang.healthIns, 2840);
});

test('洗車紀錄表：獎金＝數量合計×單價；帶入薪資，手動非 0 金額優先', async () => {
  const { carwashBonusOf } = await import(pathToFileURL(generated));
  const data = { rate: 8, units: { test: { 1: 11, 2: 9.5, 3: 8.2 } }, sales: {} };
  assert.equal(carwashBonusOf(data, 'test'), Math.round(28.7 * 8));
  assert.equal(carwashBonusOf(data, 'other'), null);
  assert.equal(carwashBonusOf(null, 'test'), null);
  const auto = salaryEffectiveRecord(emp, {}, [], year, month, 2, holidays, data);
  assert.equal(auto.carWash, 230);
  const savedZero = { test: { [ym]: { carWash: 0 } } };
  assert.equal(salaryEffectiveRecord(emp, savedZero, [], year, month, 2, holidays, data).carWash, 230);
  const manual = { test: { [ym]: { carWash: 999 } } };
  assert.equal(salaryEffectiveRecord(emp, manual, [], year, month, 2, holidays, data).carWash, 999);
  assert.equal(salaryEffectiveRecord(emp, {}, [], year, month, 2, holidays, null).carWash, 0);
});

test('洗車紀錄表：按「開啟試算表」會跳到後端回傳的分頁網址；讀取後彙總顯示獎金', async () => {
  const { CarwashPanel } = await import(pathToFileURL(generated));
  const opened = { location: { href: '' }, closed: false };
  global.window = { open: () => opened, storage: {
    getCarwash: async () => ({ rate: 8, units: { test: { 1: 10, 2: 5.5 } }, sales: { 1: { '早': { 180: 2 } } }, unknown: ['外人'] }),
    openCarwashSheet: async (ym2) => `https://docs.google.com/spreadsheets/d/x/edit#gid=${ym2}`,
  } };
  let view;
  await act(async () => { view = create(React.createElement(CarwashPanel, { employees: [emp] })); });
  await act(async () => {});
  const text = () => JSON.stringify(view.toJSON());
  assert.match(text(), /124/); // (10+5.5)×8
  assert.match(text(), /360/); // 2×180
  assert.match(text(), /外人/);
  const open = view.root.findAllByType('button').find(b => String(b.props.children).includes('洗車試算表填寫'));
  await act(async () => { await open.props.onClick(); });
  assert.equal(opened.location.href, `https://docs.google.com/spreadsheets/d/x/edit#gid=${ym}`);
  await act(async () => view.unmount());
});

test('報表分頁「洗車統計」單獨印洗車三頁（不含薪資表）：欄位是前 8 位員工，第 9 位有數字接在後面；該月沒有分頁就照範本建立再印空白表', async () => {
  const { CarwashPanel } = await import(pathToFileURL(generated));
  const staff = Array.from({ length: 9 }, (_, i) => ({ id: `e${i + 1}`, name: `員工${i + 1}`, status: 'active' }));
  let html = '', created = 0, data = { rate: 8, units: { e9: { 1: 10, 2: 5.5 } }, sales: { 1: { '早': { 180: 2 } } } };
  global.window = { storage: {
    getCarwash: async () => data,
    openCarwashSheet: async () => { created++; data = { rate: 8, units: {}, sales: {} }; return 'https://docs.google.com/x'; },
  } };
  global.document = { createElement: () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } }), body: { style: {}, appendChild() {} } };
  const names = () => [...html.matchAll(/<th class="name">([^<]*)<\/th>/g)].map((m) => m[1]);
  let view;
  await act(async () => { view = create(React.createElement(CarwashPanel, { employees: staff })); });
  await act(async () => { await button(view, '洗車統計').props.onClick(); });
  assert.equal(html.match(/class="page"/g).length, 3);
  assert.doesNotMatch(html, /薪資表/);
  assert.deepEqual(names(), staff.map((e) => e.name)); // 前 8 位＋表上有數字的第 9 位
  assert.match(html, /<th colspan="2">洗車獎金<\/th>(<td class="shade">0<\/td>){8}<td class="shade">124<\/td><td>124<\/td>/); // (10+5.5)×8
  assert.match(html, /<th>總計<\/th><td>360<\/td>/); // 180×2
  assert.equal(created, 0); // 已有分頁就不建立
  html = ''; data = null;
  await act(async () => { await button(view, '洗車統計').props.onClick(); });
  assert.equal(created, 1);
  assert.deepEqual(names(), staff.slice(0, 8).map((e) => e.name)); // 空白表：前 8 位員工
  assert.match(html, /<th colspan="2">洗車獎金<\/th>(<td class="shade">0<\/td>){8}<td>0<\/td>/);
  await act(async () => view.unmount());
});

test('洗車統計版面：欄位照員工（薪資）順序，單日合計＝數量×單價，早晚班金額與月底總計', async () => {
  const { CarwashPanel } = await import(pathToFileURL(generated));
  const a = { id: 'a', name: 'A', status: 'active' }, b = { id: 'b', name: 'B', status: 'active' };
  let html = '', view;
  global.window = { storage: { getCarwash: async () => ({ rate: 8, units: { b: { 1: 2 }, a: { 1: 1.5, 16: 1 } }, sales: { 1: { '早': { 80: 2, 250: 1 } }, 16: { '晚': { 100: 3 } } } }) } };
  global.document = { createElement: () => ({ style: {}, append() {}, remove() {}, set srcdoc(v) { html = v; } }), body: { style: {}, appendChild() {} } };
  await act(async () => { view = create(React.createElement(CarwashPanel, { employees: [a, b] })); });
  await act(async () => { await button(view, '洗車統計').props.onClick(); });
  const days = new Date(year, month, 0).getDate();
  assert.match(html, /<th class="name">A<\/th><th class="name">B<\/th>/); // 照員工名單（薪資）順序，和範本建立分頁時一樣
  assert.match(html, new RegExp(`<td>${month}月1日</td><td>星期.</td><td>1.5</td><td>2</td><td class="shade">28</td>`)); // (1.5+2)×8
  assert.match(html, /<th colspan="2">洗車獎金<\/th><td class="shade">20<\/td><td class="shade">16<\/td><td>36<\/td>/); // A 2.5×8、B 2×8
  assert.match(html, new RegExp(`>${month}月${days}日<`));
  assert.doesNotMatch(html, new RegExp(`>${month}月${days + 1}日<`));
  assert.match(html, /<td>早<\/td><td>2<\/td><td><\/td><td><\/td><td>1<\/td><td>410<\/td>/); // 80×2＋250×1
  assert.match(html, /<td class="shade">晚<\/td><td><\/td><td>3<\/td><td><\/td><td><\/td><td>300<\/td>/);
  assert.match(html, /<th>總計<\/th><td>710<\/td>/);
  await act(async () => view.unmount());
});
