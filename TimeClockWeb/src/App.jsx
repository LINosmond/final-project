import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { readAdminSnapshot, writeAdminSnapshot, clearAdminSnapshot } from "./startupSnapshot.js";
import { isStandaloneApp, reportHtmlToPdf, sharePdf } from "./reportPdf.js";

const FONT_IMPORT = "https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap";

export const isCurrentEmployee = e => !!e && e.status !== "pending" && e.status !== "archived";

export function visibleDeclarationSnapshot(snapshot, employees) {
  const currentIds = new Set(employees.filter(isCurrentEmployee).map(e => e.id));
  return { ...snapshot, emps: Object.fromEntries(Object.entries(snapshot?.emps || {}).filter(([id]) => currentIds.has(id))) };
}

const COLORS = {
  bg: "#1B1A17",
  panel: "#242220",
  panelRaised: "#2E2B27",
  border: "#3A362F",
  borderSoft: "#302D28",
  brass: "#C99A3B",
  brassDim: "#8A6B2C",
  brassSoft: "#3A331F",
  green: "#5B9279",
  greenSoft: "#233129",
  red: "#B05B4E",
  redSoft: "#332420",
  text: "#F1ECE1",
  textMuted: "#9C9689",
  textFaint: "#6E6A60",
  cardPaper: "#FBFAF4",
  cardBlue: "#2C5F94",
  cardBlueSoft: "#DCE7F0",
  cardLine: "#B9CBDD",
  cardRedBg: "#F7DEDC",
  cardRedText: "#B23B2E",
  cardAmberBg: "#F5E7C6",
  cardAmberText: "#8A5F12",
};

function pad2(n) { return String(n).padStart(2, "0"); }

function fmtHM(d) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtDateKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function fmtDateLabel(d) {
  const wd = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} ${wd}`;
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 打卡採整點／半點制：算出當下時間「前一個」與「後一個」半點，讓員工自己選
function halfHourOptions(date) {
  const mins = date.getHours() * 60 + date.getMinutes();
  const prev = Math.floor(mins / 30) * 30;
  const next = Math.min(prev + 30, 24 * 60 - 30);
  const toObj = (m) => ({ minutes: m, h: Math.floor(m / 60), m: m % 60 });
  return prev === next ? [toObj(prev)] : [toObj(prev), toObj(next)];
}

// 上班打卡選「前一個半點」的寬限：現在時間減前一個半點不可超過 6 分鐘（6 分整可、6 分 1 秒不可）
export const CLOCK_IN_EARLIER_GRACE_MS = 6 * 60 * 1000;
const LAST_SLOT_MINUTES = 24 * 60 - 30; // 23:30，halfHourOptions 最晚只給到這一格

// 判斷在 nowDate 這個時間點能不能選 slotMinutes（當天第幾分鐘）這個半點來打卡
// - 下班打卡（type !== "in"）不限制
// - 選的是現在或之後的半點，一律可以
// - 選的是之前的半點：距離現在 ≤ 6 分鐘才可以
// - 例外：23:30 之後只剩 23:30 一個選項（沒有更晚的半點可選），維持原本行為，避免整晚無法上班打卡
export function canPickEarlierSlot(type, nowDate, slotMinutes) {
  if (type !== "in") return true;
  const d = new Date(nowDate);
  const nowMs = ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds();
  let diffMs = nowMs - slotMinutes * 60000;
  // 「後一個半點」最多只在 30 分鐘後；比這更晚的半點視為前一天（跨午夜、畫面停留太久的情況）
  if (diffMs < -30 * 60000) diffMs += 24 * 60 * 60000;
  if (diffMs <= 0) return true;
  if (diffMs <= CLOCK_IN_EARLIER_GRACE_MS) return true;
  if (slotMinutes === LAST_SLOT_MINUTES && diffMs < 30 * 60000) return true;
  return false;
}

// 管理員補登／修改時間：全天所有半點時刻（00:00, 00:30, ... 23:30）
const HALF_HOUR_SLOTS = Array.from({ length: 48 }, (_, i) => {
  const h = Math.floor(i / 2);
  const m = i % 2 === 0 ? "00" : "30";
  return `${String(h).padStart(2, "0")}:${m}`;
});

function normalizePhone(v) {
  return String(v || "").replace(/\s|-/g, "");
}

// 計算兩個經緯度之間的距離（公尺）
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 取得目前裝置定位（Promise 包裝）
function getCurrentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("此裝置或瀏覽器不支援定位功能"));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 10000,
      maximumAge: 0,
    });
  });
}

// 管理員密碼不放在前端：由後端 Script Properties 的 ADMIN_PASSWORD 驗證。
const ADMIN_ACCOUNT = { name: "上盛" };

// 台灣國定假日自動偵測
// 2025、2026 為行政院人事行政總處公告之精確日期（含補假、小年夜等）
// 其餘年份則以固定國曆日期的假日做保守偵測（無法涵蓋農曆節日與補假調整）
const TAIWAN_HOLIDAYS_BY_YEAR = {
  2025: [
    "2025-01-01", // 元旦
    "2025-01-27", // 小年夜（除夕前一日）
    "2025-01-28", // 除夕
    "2025-01-29", // 春節初一
    "2025-01-30", // 春節初二
    "2025-01-31", // 春節初三
    "2025-02-28", // 和平紀念日
    "2025-04-03", // 兒童節及民族掃墓節同一日，前一日補假
    "2025-04-04", // 兒童節／民族掃墓節
    "2025-05-01", // 勞動節
    "2025-05-30", // 端午節補假
    "2025-05-31", // 端午節
    "2025-09-28", // 教師節（逢週日）
    "2025-09-29", // 教師節補假
    "2025-10-06", // 中秋節
    "2025-10-10", // 國慶日
    "2025-10-24", // 台灣光復節補假
    "2025-10-25", // 台灣光復節
    "2025-12-25", // 行憲紀念日
  ],
  2026: [
    "2026-01-01", // 元旦
    "2026-02-15", // 小年夜
    "2026-02-16", // 除夕
    "2026-02-17", // 春節初一
    "2026-02-18", // 春節初二
    "2026-02-19", // 春節初三
    "2026-02-20", // 小年夜補假
    "2026-02-27", // 和平紀念日補假
    "2026-02-28", // 和平紀念日
    "2026-04-03", // 兒童節補假
    "2026-04-04", // 兒童節
    "2026-04-05", // 清明節
    "2026-04-06", // 清明節補假
    "2026-05-01", // 勞動節
    "2026-06-19", // 端午節
    "2026-09-25", // 中秋節
    "2026-09-28", // 教師節
    "2026-10-09", // 國慶日補假
    "2026-10-10", // 國慶日
    "2026-10-25", // 台灣光復節
    "2026-10-26", // 台灣光復節補假
    "2026-12-25", // 行憲紀念日
  ],
};

// 沒有精確資料的年份，退而求其次偵測固定國曆日期的假日（無法涵蓋農曆節日、補假調整）
const FIXED_MD_HOLIDAYS = new Set(["01-01", "02-28", "04-04", "05-01", "09-28", "10-10", "10-25", "12-25"]);

function isAutoHoliday(dateKey) {
  const year = dateKey.slice(0, 4);
  const list = TAIWAN_HOLIDAYS_BY_YEAR[year];
  if (list) return list.includes(dateKey);
  return FIXED_MD_HOLIDAYS.has(dateKey.slice(5));
}

function FlapDigit({ value }) {
  return (
    <span
      key={value}
      style={{
        display: "inline-block",
        fontFamily: "'Space Mono', monospace",
        fontWeight: 700,
        fontSize: 40,
        color: COLORS.text,
        background: COLORS.panelRaised,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 6,
        padding: "4px 6px",
        minWidth: 30,
        textAlign: "center",
        animation: "flapIn 0.25s ease-out",
      }}
    >
      {value}
    </span>
  );
}

function SplitFlapClock({ now }) {
  const h = pad2(now.getHours()).split("");
  const m = pad2(now.getMinutes()).split("");
  const s = pad2(now.getSeconds()).split("");
  const Sep = () => (
    <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 32, color: COLORS.brass, padding: "0 2px", alignSelf: "center" }}>:</span>
  );
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 3 }}>
      {h.map((d, i) => <FlapDigit key={"h" + i} value={d} />)}
      <Sep />
      {m.map((d, i) => <FlapDigit key={"m" + i} value={d} />)}
      <Sep />
      {s.map((d, i) => <FlapDigit key={"s" + i} value={d} />)}
    </div>
  );
}

function LedgerCard({ children }) {
  return (
    <div
      style={{
        background: COLORS.panel,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 10,
        position: "relative",
        overflow: "hidden",
      }}
    >
      <div style={{
        position: "absolute", top: 0, left: 0, right: 0, height: 4,
        backgroundImage: `repeating-linear-gradient(90deg, ${COLORS.bg} 0 6px, transparent 6px 12px)`,
      }} />
      <div style={{ paddingTop: 10 }}>{children}</div>
    </div>
  );
}

function Toast({ msg, tone }) {
  if (!msg) return null;
  const isErr = tone === "error";
  return (
    <div style={{
      position: "sticky", top: 0, zIndex: 20,
      background: isErr ? COLORS.redSoft : COLORS.brassSoft,
      border: `1px solid ${isErr ? "#A9584B" : COLORS.brassDim}`,
      color: isErr ? COLORS.red : COLORS.brass,
      borderRadius: 8, padding: "8px 12px",
      fontSize: 13, fontFamily: "'IBM Plex Sans', sans-serif", textAlign: "center",
      marginBottom: 12,
    }}>
      {msg}
    </div>
  );
}

function TextField({ label, ...props }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <label style={{ fontSize: 12, color: COLORS.textMuted, display: "block", marginBottom: 6 }}>{label}</label>
      <input
        {...props}
        style={{
          width: "100%", padding: "11px 12px", borderRadius: 8,
          background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
          color: COLORS.text, fontSize: 15, outline: "none",
        }}
      />
    </div>
  );
}

// 密碼顯示切換用的眼睛圖示：off=false 是睜眼（目前隱藏，可點開）、off=true 是劃掉的眼睛（目前顯示，可點關）
function EyeIcon({ off }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {off ? (
        <>
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
          <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
          <line x1="1" y1="1" x2="23" y2="23" />
        </>
      ) : (
        <>
          <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

function LoginView({ employees, onLogin, flash }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const n = name.trim();
    const p = normalizePhone(phone);
    if (!n) return flash("請輸入姓名（帳號）", "error");
    const isAdminAttempt = n === ADMIN_ACCOUNT.name;
    if (!p || (!isAdminAttempt && p.length < 8)) return flash("請輸入正確的手機號碼（密碼）", "error");

    setBusy(true);
    const result = await onLogin(n, p);
    setBusy(false);
    if (result === "wrong") flash("姓名或手機號碼不正確", "error");
  };

  const existing = employees.find((e) => e.name === name.trim());
  const isAdminName = name.trim() === ADMIN_ACCOUNT.name;

  return (
    <div>
      <div style={{ textAlign: "center", margin: "24px 0 28px" }}>
        <div style={{ fontSize: 12, letterSpacing: 2, color: COLORS.textFaint, textTransform: "uppercase" }}>sign in</div>
        <div style={{ fontSize: 20, fontWeight: 600, marginTop: 4 }}>員工登入</div>
        <div style={{ fontSize: 12, color: COLORS.textFaint, marginTop: 6 }}>
          帳號為姓名，密碼為手機號碼。第一次登入將自動建立帳號。
        </div>
      </div>

      <TextField
        label="姓名（帳號）"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="請輸入姓名"
      />
      <div style={{ marginBottom: 12 }}>
        <label style={{ fontSize: 12, color: COLORS.textMuted, display: "block", marginBottom: 6 }}>手機號碼（密碼）</label>
        <div style={{ position: "relative" }}>
          <input
            type={showPw ? "text" : "password"}
            inputMode="numeric"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            placeholder="請輸入手機號碼"
            style={{
              width: "100%", padding: "11px 44px 11px 12px", borderRadius: 8,
              background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
              color: COLORS.text, fontSize: 15, outline: "none",
            }}
          />
          <button
            type="button"
            onClick={() => setShowPw((v) => !v)}
            aria-label={showPw ? "隱藏密碼" : "顯示密碼"}
            title={showPw ? "隱藏密碼" : "顯示密碼"}
            style={{
              position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)",
              background: "none", border: "none", cursor: "pointer",
              color: showPw ? COLORS.brass : COLORS.textMuted,
              padding: 6, display: "flex", alignItems: "center", justifyContent: "center",
            }}
          >
            <EyeIcon off={showPw} />
          </button>
        </div>
      </div>

      <button
        onClick={submit}
        disabled={busy}
        style={{
          width: "100%", padding: "13px 0", borderRadius: 10, border: "none",
          background: COLORS.brass, color: "#1B1A17", fontWeight: 700, fontSize: 15,
          cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1, marginTop: 4,
        }}
      >
        {existing || isAdminName ? "登入" : "建立帳號並登入"}
      </button>
    </div>
  );
}

// 待審核帳號登入後看到的畫面：不能打卡，等管理員通過後（靠輪詢重新載入）會自動切換成打卡畫面
function PendingView({ emp }) {
  return (
    <div style={{ textAlign: "center", padding: "48px 20px" }}>
      <div style={{ fontSize: 40, marginBottom: 12 }}>🕓</div>
      <div style={{ fontSize: 18, fontWeight: 600, color: COLORS.text, marginBottom: 10 }}>
        等待管理員審核
      </div>
      <div style={{ fontSize: 14, color: COLORS.textMuted, lineHeight: 1.7, maxWidth: 320, margin: "0 auto" }}>
        {emp?.name ? <b style={{ color: COLORS.brass }}>{emp.name}</b> : "您"} 的帳號申請已送出。<br />
        管理員審核通過後，就能開始打卡，這個畫面會自動切換，不用重新登入。
      </div>
      <div style={{
        marginTop: 20, display: "inline-block",
        background: COLORS.brassSoft, border: `1px solid ${COLORS.brassDim}`,
        color: COLORS.brass, borderRadius: 8, padding: "6px 14px", fontSize: 12,
      }}>
        狀態：待審核
      </div>
    </div>
  );
}

export default function TimeClockApp() {
  const [now, setNow] = useState(new Date());
  const openedAt = useRef(Date.now());
  const [tab, setTab] = useState("punch");
  const [employees, setEmployees] = useState(null);
  const [punches, setPunches] = useState(null);
  const [holidays, setHolidays] = useState(null); // array of "YYYY-MM-DD" strings
  const [companyLocation, setCompanyLocation] = useState(null); // { lat, lng, radius } or null = 不限制
  const [otMultiplier, setOtMultiplier] = useState(null); // 平日超過 8 小時部分的工時倍率，預設 2
  const [salary, setSalary] = useState(null); // 薪資設定：{ "<empId>": { "<YYYY-MM>": {...} } }
  const [declaration, setDeclaration] = useState({}); // 申報表快照：{ "<YYYY-MM>": { generatedAt, emps: {...} } }（獨立資料，不動真實打卡/薪資）
  const [sessionId, setSessionId] = useState("");
  const [sessionType, setSessionType] = useState(""); // "employee" | "admin"
  const [sessionChecked, setSessionChecked] = useState(false);
  const [adminExpiredFlag, setAdminExpiredFlag] = useState(false);
  const [sessionPw, setSessionPw] = useState(""); // 員工登入時的手機號碼（僅存在本機，查自己薪資時由後端驗證身分用）
  const [salaryVisible, setSalaryVisible] = useState(false); // 管理員是否開放員工查看上個月薪資
  const salaryVisiblePending = useRef(0);
  const [sessionNotice, setSessionNotice] = useState("");
  const [syncError, setSyncError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [readyScope, setReadyScope] = useState("");
  const [preview, setPreview] = useState(null);
  const adminSessionToken = useRef("");
  const snapshotRevision = useRef(0);
  const archiveWrite = useRef(false);
  const syncInFlight = useRef(null);
  const mounted = useRef(false);
  const syncScope = sessionChecked ? `${sessionType}:${sessionId}` : "restoring";
  const currentScope = useRef(syncScope);
  currentScope.current = syncScope;
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState("");
  const [toastTone, setToastTone] = useState("info");
  const toastTimer = useRef(null);
  // 有本機打卡紀錄正在背景寫回試算表時設為 true，讓輪詢暫時不要用伺服器舊資料覆蓋掉剛改的內容
  const punchesWriteInFlight = useRef(false);
  // 剛在本機改過員工清單（新增/移除/排序）時，記錄「我們寫進去的內容簽章 + 時間」。
  // 在伺服器回傳的資料確認等於這份內容之前，輪詢一律忽略伺服器的員工清單，
  // 避免「改動前就已送出、卻比較晚才回來」的輪詢把剛存好的順序又蓋回舊的（順序閃回 bug）。
  const employeesPending = useRef(null);
  // 薪資同理：本機剛存過薪資後，在伺服器確認同步成這份之前，輪詢忽略伺服器薪資，
  // 避免較舊的輪詢回應把剛存好（或正在編輯）的薪資清掉、閃回舊值。
  const salaryPending = useRef(null);
  // 申報表快照同理：本機存過後，在伺服器確認同步前，輪詢忽略伺服器的 declaration，避免蓋掉剛固定的。
  const declarationPending = useRef(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 先讀這台裝置記住的帳號；雲端名單暫時為空，不代表使用者已登出。
  // 員工身分仍須由最新名單確認後，才會顯示可操作的打卡畫面。
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const saved = await window.storage.get("session", false);
        const parsed = saved?.value ? JSON.parse(saved.value) : null;
        if (!active) return;
        if (parsed?.type === "admin" && typeof parsed.token === "string" && parsed.token) {
          // 管理員憑證要先交給資料層，之後的請求才有管理員權限（沒有憑證的舊紀錄需重新登入）
          window.storage.setAdminToken(parsed.token);
          adminSessionToken.current = parsed.token;
          const savedPreview = await readAdminSnapshot(window.sessionStorage, window.crypto, parsed.token);
          if (!active) return;
          if (savedPreview) {
            setEmployees(savedPreview.data.employees);
            setPunches(savedPreview.data.punches);
            setHolidays(savedPreview.data.holidays);
            setOtMultiplier(savedPreview.data.otMultiplier);
            setPreview({ scope: "admin:admin", at: savedPreview.at });
          }
          setSessionId("admin");
          setSessionType("admin");
        } else if (parsed?.type === "employee" && typeof parsed.id === "string" && parsed.id) {
          setSessionPw(typeof parsed.pw === "string" ? parsed.pw : "");
          setSessionId(parsed.id);
          setSessionType("employee");
        }
      } catch {
        // 儲存空間不可用或紀錄損壞時，仍允許正常登入。
      } finally {
        if (active) setSessionChecked(true);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const flash = useCallback((msg, tone = "info") => {
    setToast(msg);
    setToastTone(tone);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 2600);
  }, []);

  const loadAll = useCallback(async () => {
    if (!sessionChecked || !mounted.current || currentScope.current !== syncScope) return;
    // 登入／切換帳號時若上一輪還在讀取，等它結束再讀新帳號需要的資料。
    // 同一帳號的重試、回到前景與排程共用同一個請求，避免堆積。
    const previous = syncInFlight.current;
    if (previous) {
      await previous.promise;
      if (previous.scope === syncScope) return;
      return loadAll();
    }
    const KEYS = sessionType
      ? ["employees", "punches", "holidays", "companyLocation", "otMultiplier", "salaryVisible"]
      : ["employees"];
    if (sessionType === "admin") KEYS.push("salary", "declaration");
    setSyncing(true);
    const promise = (async () => {
      try {
        let raw;
        try {
          raw = await window.storage.getAll(KEYS);
        } catch (error) {
          // 僅舊版後端明確不支援 getAll 才相容讀取。斷線／逾時不可放大為多輪請求。
          if (error.code !== "UNSUPPORTED_ACTION") throw error;
          raw = {};
          for (const key of KEYS) {
            const res = await window.storage.get(key, true);
            raw[key] = res ? res.value : null;
          }
        }
        if (!mounted.current || currentScope.current !== syncScope) return;
        // 整批先解析及驗證，再更新畫面；破損回應不能當成空名單。
        if (!raw || typeof raw !== "object" || KEYS.some((key) => !Object.prototype.hasOwnProperty.call(raw, key))) {
          throw new Error("資料不完整");
        }
        const values = {};
        for (const key of KEYS) values[key] = raw[key] == null ? null : JSON.parse(raw[key]);
        if (values.employees != null && (!Array.isArray(values.employees) || values.employees.some((emp) => !emp || typeof emp.id !== "string"))) {
          throw new Error("員工資料格式不正確");
        }
        if (values.punches != null && !Array.isArray(values.punches)) throw new Error("打卡資料格式不正確");

        // 未要求的欄位保留現狀；明確的 null 使用預設值；JSON 已整批驗證。
        const parse = (value, fallback) => {
          if (value === undefined) return undefined;
          if (value == null) return fallback;
          return value;
        };

        // 防止暫時性讀取到空清單（Apps Script 偶爾會回空）就把畫面上的資料清掉：
        // 若原本已有資料、這次卻讀到空陣列，視為暫時性問題、保留原本的，避免畫面閃「尚無資料」
        const keepIfTransientEmpty = (next, prev) =>
          Array.isArray(next) && next.length === 0 && Array.isArray(prev) && prev.length > 0 ? prev : next;

        const sv = parse(values.salaryVisible, false);
        if (sv !== undefined && Date.now() - salaryVisiblePending.current > 8000) setSalaryVisible(sv === true);

        const emp = parse(values.employees, []);
        if (emp !== undefined) {
          const pend = employeesPending.current;
          if (pend && Date.now() - pend.at < 15000) {
            // 尚有未確認的本機寫入：只有當伺服器資料「等於我們寫的內容」時才接受並解除等待；
            // 否則視為較舊的輪詢回應，忽略之，維持畫面上剛存好的順序。
            if (JSON.stringify(emp) === pend.sig) {
              employeesPending.current = null;
              setEmployees((prev) => sessionType === "employee" ? emp : keepIfTransientEmpty(emp, prev));
            }
          } else {
            if (pend) employeesPending.current = null; // 超過 15 秒仍未確認，放棄等待，恢復同步
            setEmployees((prev) => sessionType === "employee" ? emp : keepIfTransientEmpty(emp, prev));
          }
        }

        const pun = parse(values.punches, []);
        // 若有本機打卡編輯正在背景寫回，暫時不要用伺服器資料覆蓋，避免剛改的內容閃回舊值
        if (pun !== undefined && !punchesWriteInFlight.current) {
          setPunches((prev) => keepIfTransientEmpty(pun, prev));
        }

        let hol = parse(values.holidays, {});
        if (hol !== undefined) {
          if (Array.isArray(hol)) {
            // 相容舊版資料格式（純日期陣列）：轉換成覆寫表
            const migrated = {};
            hol.forEach((d) => { migrated[d] = true; });
            hol = migrated;
          }
          setHolidays(hol);
        }

        const loc = parse(values.companyLocation, null);
        if (loc !== undefined) setCompanyLocation(loc);

        const ot = parse(values.otMultiplier, 2);
        if (ot !== undefined) setOtMultiplier(ot);

        const dec = parse(values.declaration, {});
        if (dec !== undefined) {
          const pend = declarationPending.current;
          if (pend && Date.now() - pend.at < 15000) {
            if (JSON.stringify(dec) === pend.sig) declarationPending.current = null;
          }
          if (!declarationPending.current) {
            setDeclaration((prev) => (dec && Object.keys(dec).length === 0 && prev && Object.keys(prev).length > 0 ? prev : dec));
          }
        }

        setReadyScope(syncScope);
        setPreview(null);
        setSyncError("");
        if (sessionType === "admin" && !employeesPending.current && !punchesWriteInFlight.current) {
          const token = adminSessionToken.current;
          const revision = snapshotRevision.current;
          void writeAdminSnapshot(window.sessionStorage, window.crypto, token, {
            employees: emp, punches: pun, holidays: hol, otMultiplier: ot,
          }, () => mounted.current && currentScope.current === syncScope && adminSessionToken.current === token &&
            snapshotRevision.current === revision && !archiveWrite.current);
        }
        const sal = parse(values.salary, {});
        if (sal !== undefined) {
          const pend = salaryPending.current;
          if (pend?.writing) return;
          if (pend && Date.now() - pend.at >= 15000) salaryPending.current = null;
          if (pend && Date.now() - pend.at < 15000) {
            // 尚有未確認的本機薪資寫入：只有伺服器資料等於我們寫的內容才接受，否則忽略（避免清空剛存的）
            if (JSON.stringify(sal) === pend.sig) salaryPending.current = null;
            else return; // 這次輪詢的薪資是較舊的回應，整批忽略（其餘欄位已於上方套用）
          }
          if (!salaryPending.current) {
            // 避免暫時性讀到空物件就清掉已載入的薪資設定
            setSalary((prev) => (sal && Object.keys(sal).length === 0 && prev && Object.keys(prev).length > 0 ? prev : sal));
          }
        }
      } catch (err) {
        if (err && err.code === "ADMIN_EXPIRED") { setAdminExpiredFlag(true); return; }
        if (mounted.current && currentScope.current === syncScope) {
          // 附上實際錯誤原因，方便判斷是網路、逾時還是後端錯誤
          const detail = err && err.message ? `（原因：${String(err.message).slice(0, 160)}）` : "";
          setSyncError(`暫時無法更新資料，請檢查網路後重試。登入狀態已保留。${detail}`);
        }
      }
    })();
    const request = { scope: syncScope, promise };
    syncInFlight.current = request;
    try {
      await promise;
    } finally {
      if (syncInFlight.current === request) syncInFlight.current = null;
      if (mounted.current && currentScope.current === syncScope) setSyncing(false);
    }
  }, [sessionChecked, sessionType, syncScope]);

  // 完成一輪後才安排下一輪；手機切到背景時暫停，回到前景立即確認最新資料。
  useEffect(() => {
    if (!sessionChecked) return;
    let active = true;
    let timer;
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const run = async () => {
      clearTimeout(timer);
      if (!active || !visible()) return;
      await loadAll();
      if (active && visible()) {
        clearTimeout(timer);
        timer = setTimeout(run, 30000);
      }
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (visible()) run();
    };
    if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", onVisibility);
    run();
    return () => {
      active = false;
      clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", onVisibility);
    };
  }, [loadAll, sessionChecked]);

  const saveEmployees = async (next) => {
    if (archiveWrite.current) return;
    const payload = JSON.stringify(next);
    setEmployees(next);
    // 先記下這份內容的簽章；在輪詢讀到伺服器已同步成這份之前，都不讓舊的輪詢回應覆蓋畫面。
    employeesPending.current = { sig: payload, at: Date.now() };
    try {
      await window.storage.set("employees", payload, true);
    } catch (e) {
      employeesPending.current = null; // 寫入失敗，恢復接受伺服器資料
      flash("儲存帳號資料失敗，請稍後再試", "error");
    }
  };

  // 管理員：調整員工在名冊/下拉/匯出中的順序（與相鄰的「已審核」員工對調）
  const moveEmployeeAdmin = (id, dir) => {
    const list = [...(employees || [])];
    const idx = list.findIndex((e) => e.id === id);
    if (idx < 0) return;
    let j = idx + dir;
    while (j >= 0 && j < list.length && !isCurrentEmployee(list[j])) j += dir;
    if (j < 0 || j >= list.length) return;
    [list[idx], list[j]] = [list[j], list[idx]];
    saveEmployees(list);
  };

  const savePunches = async (next) => {
    setPunches(next);
    try {
      await window.storage.set("punches", JSON.stringify(next), true);
    } catch (e) {
      if (e.resultUnknown) {
        flash("打卡結果尚未確認，請先核對更新後的紀錄，避免重複送出", "error");
        await loadAll();
      } else {
        flash("打卡儲存失敗，請稍後再試", "error");
      }
    }
  };

  const saveHolidays = async (next) => {
    setHolidays(next);
    try {
      await window.storage.set("holidays", JSON.stringify(next), true);
    } catch (e) {
      flash("國定假日設定儲存失敗，請稍後再試", "error");
    }
  };

  const toggleHoliday = async (dateKey, checked) => {
    const next = { ...(holidays || {}), [dateKey]: checked };
    await saveHolidays(next);
  };

  const saveCompanyLocation = async (loc) => {
    setCompanyLocation(loc);
    try {
      await window.storage.set("companyLocation", JSON.stringify(loc), true);
      flash("已更新打卡地點限制");
    } catch (e) {
      flash("儲存地點設定失敗，請稍後再試", "error");
    }
  };

  const clearCompanyLocation = async () => {
    setCompanyLocation(null);
    try {
      await window.storage.delete("companyLocation", true);
      flash("已停用打卡地點限制");
    } catch (e) {
      flash("停用失敗，請稍後再試", "error");
    }
  };

  const saveOtMultiplier = async (multiplier) => {
    setOtMultiplier(multiplier);
    try {
      await window.storage.set("otMultiplier", JSON.stringify(multiplier), true);
      flash("已更新超時倍率設定");
    } catch (e) {
      flash("儲存超時倍率失敗，請稍後再試", "error");
    }
  };

  // 儲存某位員工某個月的薪資設定（寫入成功後才更新畫面）；defaults＝該員工的固定設定，供每月自動帶入
  const saveSalaryRecord = async (empId, ym, record, defaults) => {
    // 切換分頁後重新開啟薪資頁，也不能同時送出第二份整包資料。
    if (salaryPending.current?.writing) {
      flash("薪資儲存中，請稍候再試", "error");
      return;
    }
    const base = salary || {};
    const empData = { ...(base[empId] || {}), [ym]: record };
    if (defaults) empData.defaults = defaults;
    const next = { ...base, [empId]: empData };
    const payload = JSON.stringify(next);
    // 先記下簽章：在伺服器同步成這份之前，輪詢不會用舊薪資覆蓋，避免「沒存到又清空」
    salaryPending.current = { sig: payload, at: Date.now(), writing: true };
    try {
      await window.storage.set("salary", payload, true);
      setSalary(next);
      salaryPending.current = { sig: payload, at: Date.now() };
      flash("已儲存薪資");
      if (salaryVisible) publishLastMonthSalary(next).catch(() => {}); // 已開放時，同步更新員工可見的明細
    } catch (e) {
      salaryPending.current = null; // 寫入失敗，恢復接受伺服器資料
      if (/forbidden/i.test(e && e.message)) { adminExpired(); return; }
      flash(`薪資儲存失敗，請稍後再試（原因：${String((e && e.message) || "未知").slice(0, 80)}）`, "error");
    }
  };

  // 儲存（固定）某個月的申報表快照（獨立資料，不動真實打卡/薪資）。ym 已含月份；snap 為當月整份快照。
  const saveDeclaration = async (ym, snap) => {
    const base = declaration || {};
    const next = { ...base, [ym]: snap };
    const payload = JSON.stringify(next);
    setDeclaration(next);
    declarationPending.current = { sig: payload, at: Date.now() };
    try {
      await window.storage.set("declaration", payload, true);
    } catch (e) {
      declarationPending.current = null;
      flash("申報表固定失敗，請稍後再試", "error");
    }
  };

  // 發佈「上個月」每位員工的薪資明細到受保護的 salaryPublished（只有後端驗證過的員工，才能查到自己那一筆）
  const publishLastMonthSalary = async (salaryData) => {
    const now = new Date();
    let py = now.getFullYear(), pm = now.getMonth(); // getMonth() 為 0 起算＝上個月的 1 起算月份
    if (pm < 1) { pm = 12; py -= 1; }
    const ym = `${py}-${pad2(pm)}`;
    const out = {};
    const cw = await loadCarwash(ym).catch(() => null);
    (employees || []).filter(isCurrentEmployee).forEach((e) => {
      const rec = salaryEffectiveRecord(e, salaryData, punches || [], py, pm, otMultiplier ?? 2, holidays || {}, cw);
      const cc = salaryCalc(rec);
      out[e.id] = { ...rec, gross: cc.gross, net: cc.net, netRounded: cc.netRounded };
    });
    await window.storage.set("salaryPublished", JSON.stringify({ [ym]: out }), true);
  };

  const saveSalaryVisible = async (v) => {
    setSalaryVisible(v);
    salaryVisiblePending.current = Date.now();
    try {
      if (v) await publishLastMonthSalary(salary || {}); // 先發佈資料再開放
      else await window.storage.set("salaryPublished", "{}", true); // 關閉時一併清掉已發佈的明細
      await window.storage.set("salaryVisible", JSON.stringify(v), true);
      flash(v ? "已開放員工查看上個月薪資" : "已關閉員工查看薪資");
    } catch (e) {
      setSalaryVisible(!v);
      flash("設定失敗，請稍後再試", "error");
    }
  };

  const republishSalary = async () => {
    try {
      await publishLastMonthSalary(salary || {});
      flash("已更新員工可見的薪資");
    } catch (e) {
      flash("更新失敗，請稍後再試", "error");
    }
  };

  const rememberSession = async (id, type, secret) => {
    try {
      // 管理員存後端發的憑證（不存密碼）；員工存登入用的手機號碼（查自己薪資時給後端驗證）
      const rec = type === "admin" ? { id, type, token: secret || "" } : { id, type, pw: secret || "" };
      await window.storage.set("session", JSON.stringify(rec), false);
      setSessionNotice("");
    } catch (e) {
      setSessionNotice("此裝置無法保存登入，關閉後可能需要重新登入。");
    }
  };

  const handleLogin = async (name, phone) => {
    if (name === ADMIN_ACCOUNT.name) {
      // 管理員密碼由後端驗證（前端不含密碼）
      let token = "";
      try {
        token = await window.storage.adminLogin(phone);
      } catch (e) {
        // 回傳 "error"（不是 "wrong"），避免真正原因被「姓名或手機號碼不正確」蓋掉
        flash(/not configured/i.test(e.message) ? "後端尚未設定管理員密碼（ADMIN_PASSWORD），請先到 Apps Script 設定"
          : e.code === "UNSUPPORTED_ACTION" ? "後端程式尚未更新，請到 Apps Script 重新部署最新版 Code.gs"
          : "登入失敗，請稍後再試", "error");
        return "error";
      }
      if (!token) return "wrong";
      adminSessionToken.current = token;
      setPreview(null);
      setSessionId("admin");
      setSessionType("admin");
      await rememberSession("admin", "admin", token);
      flash(`管理員登入成功`);
      return "ok";
    }
    // 用伺服器端的原子操作查詢／建立帳號，避免兩台裝置幾乎同時用同一個姓名
    // 登入時，其中一邊剛建立的帳號被另一邊覆蓋掉
    let result;
    try {
      result = await window.storage.findOrCreateEmployee(name, phone);
    } catch (e) {
      flash(e.message === "employee archived" ? "此帳號已封存並停用，請聯絡管理員。" : "登入失敗，請稍後再試", "error");
      return "error";
    }
    setEmployees(result.employees);
    const emp = result.employee;
    if (!result.created && emp.phone !== phone) {
      return "wrong";
    }
    setSessionPw(phone);
    setSessionId(emp.id);
    setSessionType("employee");
    await rememberSession(emp.id, "employee", phone);
    // 待審核帳號：登入後停在「等待審核」畫面（不能打卡），管理員通過後畫面會自動切換
    if (emp.status === "pending") {
      flash(result.created ? "已送出申請，請等待管理員審核通過" : "你的帳號正在等待管理員審核");
    } else {
      flash(result.created ? `已建立帳號，歡迎 ${name}` : `歡迎回來，${emp.name}`);
    }
    return "ok";
  };

  const reviewEmployee = async (id, decision) => {
    const target = (employees || []).find((e) => e.id === id);
    setBusy(true);
    try {
      // 伺服器端原子審核，避免與其他人同時申請時互相覆蓋
      let fresh;
      try {
        fresh = await window.storage.reviewEmployee(id, decision);
      } catch (error) {
        if (error.code !== "UNSUPPORTED_ACTION") throw error;
        // 僅舊後端明確不支援時相容；逾時不能轉成整包覆寫。
        fresh = decision === "approve"
          ? (employees || []).map((e) => (e.id === id ? { ...e, status: "active" } : e))
          : (employees || []).filter((e) => e.id !== id);
        await window.storage.set("employees", JSON.stringify(fresh), true);
      }
      setEmployees(fresh);
      flash(decision === "approve" ? `已通過「${target ? target.name : ""}」的申請` : `已拒絕「${target ? target.name : ""}」的申請`);
    } catch (e) {
      flash(e.resultUnknown ? "審核結果尚未確認，請重新整理核對後再操作" : "審核失敗，請稍後再試", "error");
    } finally {
      setBusy(false);
    }
  };

  const setEmployeeArchived = async (id, archived) => {
    if (archiveWrite.current) return false;
    const scope = currentScope.current;
    archiveWrite.current = true;
    snapshotRevision.current++;
    clearAdminSnapshot(window.sessionStorage);
    setBusy(true);
    try {
      const fresh = await window.storage.setEmployeeArchived(id, archived);
      if (!mounted.current || currentScope.current !== scope) return false;
      const target = fresh.find(e => e.id === id);
      if (!target || (target.status === "archived") !== archived) throw new Error("封存狀態尚未確認");
      employeesPending.current = { sig: JSON.stringify(fresh), at: Date.now() };
      setEmployees(fresh);
      flash(archived ? "已封存員工，歷史資料已保留" : "已還原員工");
      return true;
    } catch (error) {
      if (mounted.current && currentScope.current === scope) {
        flash(error.resultUnknown ? "封存操作結果尚未確認，請重新整理核對後再操作" : "封存／還原失敗，請重新整理後再試", "error");
      }
      return false;
    } finally {
      archiveWrite.current = false;
      if (mounted.current && currentScope.current === scope) setBusy(false);
    }
  };

  // 管理員憑證過期／失效：直接登出並提示重新登入（避免讀到空薪資、存檔又失敗卻看不出原因）
  const adminExpired = () => setAdminExpiredFlag(true);
  useEffect(() => {
    if (!adminExpiredFlag) return;
    setAdminExpiredFlag(false);
    (async () => {
      await handleLogout();
      flash("管理員登入已過期，請重新登入", "error");
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminExpiredFlag]);

  const handleLogout = async () => {
    currentScope.current = ":";
    adminSessionToken.current = "";
    setPreview(null);
    clearAdminSnapshot(window.sessionStorage);
    window.storage.adminLogout();
    setSessionPw("");
    setSessionId("");
    setSessionType("");
    setSessionNotice("");
    setTab("punch");
    try {
      await window.storage.delete("session", false);
    } catch (e) {
      // 忽略刪除失敗
    }
  };

  // 資料備份／還原：讓管理員可以把資料下載成檔案，或從備份檔還原
  const exportBackup = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      employees: employees || [],
      punches: punches || [],
      holidays: holidays || {},
      otMultiplier: otMultiplier ?? 2,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `打卡系統備份_${fmtDateKey(new Date())}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    flash("已匯出備份檔案");
  };

  const importBackup = async (file) => {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!Array.isArray(data.employees) || !Array.isArray(data.punches)) {
        flash("檔案格式不正確，無法還原", "error");
        return;
      }
      setBusy(true);
      await saveEmployees(data.employees);
      await savePunches(data.punches);
      await saveHolidays(data.holidays && typeof data.holidays === "object" ? data.holidays : {});
      await saveOtMultiplier(typeof data.otMultiplier === "number" && data.otMultiplier > 0 ? data.otMultiplier : 2);
      setBusy(false);
      flash("已從備份檔還原資料");
    } catch (e) {
      flash("讀取備份檔失敗，請確認檔案是否正確", "error");
    }
  };

  const sessionEmp = useMemo(
    () => (employees || []).find((e) => e.id === sessionId && e.status !== "archived") || null,
    [employees, sessionId]
  );
  const isAdmin = sessionType === "admin";
  const sessionArchived = sessionType === "employee" && (employees || []).some(e => e.id === sessionId && e.status === "archived");

  const employeePunchesToday = useMemo(() => {
    if (!punches || !sessionId) return [];
    const key = fmtDateKey(now);
    return punches
      .filter((p) => p.employeeId === sessionId && fmtDateKey(new Date(p.ts)) === key)
      .sort((a, b) => a.ts - b.ts);
  }, [punches, sessionId, now]);

  // 一天最多可以打兩次上班、兩次下班（有中午休息的員工：上午一次、下午一次）
  const todaySessionCounts = useMemo(() => {
    if (!punches || !sessionId) return { inCount: 0, outCount: 0 };
    const key = fmtDateKey(now);
    const mine = punches.filter((p) => p.employeeId === sessionId && fmtDateKey(new Date(p.ts)) === key);
    return {
      inCount: mine.filter((p) => p.type === "in").length,
      outCount: mine.filter((p) => p.type === "out").length,
    };
  }, [punches, sessionId, now]);

  const nextAction = useMemo(() => {
    const { inCount, outCount } = todaySessionCounts;
    if (inCount > outCount) return "out";
    if (inCount < 2) return "in";
    return null;
  }, [todaySessionCounts]);

  const doPunch = async (chosenMinutes) => {
    if (!sessionEmp || !punches || !nextAction) return;
    const type = nextAction;
    // 用按下打卡當下的時間重新檢查（畫面可能停留太久，now state 已過時）
    if (!canPickEarlierSlot(type, new Date(Date.now()), chosenMinutes)) {
      flash("上班超過 6 分鐘不能選前一個時間，請改選下一個時間", "error");
      return;
    }
    const d = new Date(now);
    d.setHours(Math.floor(chosenMinutes / 60), chosenMinutes % 60, 0, 0);

    if (companyLocation && companyLocation.radius) {
      setBusy(true);
      try {
        const pos = await getCurrentPosition();
        const dist = distanceMeters(
          pos.coords.latitude, pos.coords.longitude,
          companyLocation.lat, companyLocation.lng
        );
        if (dist > companyLocation.radius) {
          setBusy(false);
          flash(`你目前不在打卡範圍內（距離約 ${Math.round(dist)} 公尺，允許範圍 ${companyLocation.radius} 公尺）`, "error");
          return;
        }
      } catch (e) {
        setBusy(false);
        flash("無法取得你的目前位置，請開啟定位權限後再試一次", "error");
        return;
      }
    }

    // ts＝員工選的半點時間（正式記錄）；actualTs＝實際按下打卡的當下時間（供管理員比對，防止亂打卡）
    const entry = { id: uid(), employeeId: sessionEmp.id, employeeName: sessionEmp.name, type, ts: d.getTime(), actualTs: Date.now() };
    setBusy(true);
    try {
      // 用伺服器端的原子操作附加打卡紀錄，避免兩筆幾乎同時送出的打卡互相覆蓋
      const freshPunches = await window.storage.appendPunch(entry);
      setPunches(freshPunches);
      flash(`${sessionEmp.name} ${type === "in" ? "上班" : "下班"}打卡成功 · 記錄為 ${fmtHM(d)}`);
    } catch (e) {
      // 後端也會擋「上班超過 6 分鐘選前一個半點」（例如手機時間不準時）
      if (e && e.message === "clock-in too late") flash("上班超過 6 分鐘不能選前一個時間，請改選下一個時間", "error");
      else flash("打卡儲存失敗，請稍後再試", "error");
    }
    setBusy(false);
  };

  // 管理員：新增／移除員工帳號
  const addEmployeeAdmin = async (name, phone) => {
    const n = name.trim();
    const p = normalizePhone(phone);
    if (!n) return flash("請輸入姓名", "error");
    if (!p) return flash("請輸入手機號碼作為登入密碼", "error");
    if ((employees || []).some((e) => e.name === n)) return flash("這個姓名已經存在了", "error");
    setBusy(true);
    // 管理員手動新增的帳號直接視為已審核（active），不需再經審核流程
    await saveEmployees([...(employees || []), { id: uid(), name: n, phone: p, status: "active" }]);
    setBusy(false);
    flash(`已新增員工「${n}」`);
  };

  const removeEmployeeAdmin = async (id) => {
    const target = (employees || []).find((e) => e.id === id);
    setBusy(true);
    await saveEmployees((employees || []).filter((e) => e.id !== id));
    setBusy(false);
    flash(target ? `已移除「${target.name}」` : "已移除");
  };

  // 管理員：修改某位員工某一天的打卡時間（上午／下午各一組上班下班，清空欄位即可刪除該筆紀錄）
  const updateDayPunch = async (employeeId, employeeName, dateKey, times) => {
    if (!punches) return;
    const others = punches.filter(
      (p) => !(p.employeeId === employeeId && fmtDateKey(new Date(p.ts)) === dateKey)
    );
    const [y, m, d] = dateKey.split("-").map(Number);
    const built = [];
    const addIfSet = (hm, type) => {
      if (!hm) return;
      const [h, mi] = hm.split(":").map(Number);
      built.push({ id: uid(), employeeId, employeeName, type, ts: new Date(y, m - 1, d, h, mi, 0, 0).getTime() });
    };
    addIfSet(times.amIn, "in");
    addIfSet(times.amOut, "out");
    addIfSet(times.pmIn, "in");
    addIfSet(times.pmOut, "out");
    const next = [...others, ...built];
    // 立即反映到畫面（不等試算表回應），讓管理員按儲存後馬上看到結果
    setPunches(next);
    flash("已更新打卡紀錄");
    // 背景寫回試算表；期間先擋住輪詢覆蓋，寫完再放行
    punchesWriteInFlight.current = true;
    try {
      await window.storage.set("punches", JSON.stringify(next), true);
    } catch (e) {
      flash("打卡儲存失敗，請稍後再試", "error");
    } finally {
      punchesWriteInFlight.current = false;
    }
  };

  const previewOnly = isAdmin && preview?.scope === syncScope && readyScope !== syncScope;
  const loading = !sessionChecked || (!!sessionType && !previewOnly && (
    readyScope !== syncScope || employees === null || punches === null || holidays === null ||
    otMultiplier === null || (isAdmin && salary === null)
  ));
  const awaitingEmployee = sessionType === "employee" && !sessionEmp;
  const retryButtonStyle = {
    margin: 8, padding: "10px 14px", minHeight: 44, borderRadius: 8,
    border: `1px solid ${COLORS.border}`, background: COLORS.panelRaised,
    color: COLORS.text, cursor: "pointer", fontSize: 14,
  };

  return (
    <div style={{
      fontFamily: "'IBM Plex Sans', sans-serif",
      background: COLORS.bg,
      color: COLORS.text,
      minHeight: "100vh",
      display: "flex",
      justifyContent: "center",
    }}>
      <style>{`
        @import url('${FONT_IMPORT}');
        @keyframes flapIn { from { transform: translateY(-6px); opacity: 0.4; } to { transform: translateY(0); opacity: 1; } }
        * { box-sizing: border-box; }
        input, select { font-family: 'IBM Plex Sans', sans-serif; }
        ::selection { background: ${COLORS.brassSoft}; }
        button {
          -webkit-user-select: none;
          user-select: none;
          -webkit-touch-callout: none;
          -webkit-tap-highlight-color: transparent;
          touch-action: manipulation;
        }
      `}</style>

      <div style={{ width: "100%", maxWidth: 440, padding: "20px 16px 40px", minHeight: "100vh" }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 18 }}>
          <div>
            <div style={{ fontSize: 12, letterSpacing: 2, color: COLORS.textFaint, textTransform: "uppercase" }}>time clock</div>
            <div style={{ fontSize: 22, fontWeight: 600, color: COLORS.text }}>員工打卡系統</div>
          </div>
          {(sessionEmp || isAdmin || sessionId) && (
            <button
              onClick={handleLogout}
              style={{ background: "none", border: "none", color: COLORS.textFaint, fontSize: 12, cursor: "pointer" }}
            >
              {isAdmin ? `${ADMIN_ACCOUNT.name}（管理員）` : (sessionEmp?.name || "已記住帳號")} · 登出
            </button>
          )}
        </div>

        {sessionNotice && <div role="status" style={{ color: COLORS.textMuted, fontSize: 13, padding: "12px 0" }}>{sessionNotice}</div>}
        {isAdmin && !loading && (
          <div role="status" data-testid="sync-status" data-state={previewOnly ? "preview" : "ready"}
            style={{ color: COLORS.textMuted, fontSize: 12, lineHeight: 1.6, marginBottom: 12 }}>
            {previewOnly
              ? `暫存紀錄（${new Date(preview.at).toLocaleTimeString("zh-TW", { hour12: false })}）· 唯讀，${syncError ? "等待重新連線" : "正在更新雲端資料…"}`
              : syncing ? "正在更新雲端資料…" : "已更新雲端資料"}
          </div>
        )}
        {syncError && (
          <div role="status" style={{ color: COLORS.textMuted, fontSize: 13, lineHeight: 1.8, padding: "12px 0" }}>
            <div>{syncError}</div>
            <button onClick={loadAll} disabled={syncing} style={retryButtonStyle}>重新整理</button>
          </div>
        )}
        {loading ? (
          <div style={{ textAlign: "center", padding: "60px 0", color: COLORS.textMuted, fontSize: 14 }}>
            {syncError ? "資料尚未載入完成" : "正在載入打卡資料…"}
            {!syncError && now.getTime() - openedAt.current >= 8000 && (
              <div style={{ fontSize: 12, lineHeight: 1.8, marginTop: 12 }}>
                連線較慢，仍在取得最新資料（{Math.floor((now.getTime() - openedAt.current) / 1000)} 秒）
              </div>
            )}
          </div>
        ) : sessionArchived ? (
          <div role="status" style={{ textAlign: "center", padding: "40px 0", color: COLORS.textMuted, lineHeight: 1.8 }}>
            <div>此帳號已封存並停用，請聯絡管理員。</div>
            <button onClick={handleLogout} style={retryButtonStyle}>切換帳號</button>
          </div>
        ) : awaitingEmployee ? (
          <div role="status" style={{ textAlign: "center", padding: "40px 0", color: COLORS.textMuted, fontSize: 14, lineHeight: 1.8 }}>
            <div>正在確認登入帳號</div>
            <div>暫時找不到員工資料，已保留登入狀態，確認後會自動開啟打卡畫面。</div>
            <button onClick={loadAll} disabled={syncing} style={retryButtonStyle}>重新確認</button>
            <button onClick={handleLogout} style={retryButtonStyle}>切換帳號</button>
          </div>
        ) : !sessionEmp && !isAdmin ? (
          <>
            <Toast msg={toast} tone={toastTone} />
            <LoginView employees={employees || []} onLogin={handleLogin} flash={flash} />
          </>
        ) : isAdmin ? (
          <>
            <Toast msg={toast} tone={toastTone} />
            <AdminView
              employees={employees}
              punches={punches}
              holidays={holidays}
              canEdit={!previewOnly}
              onAddEmployee={addEmployeeAdmin}
              onRemoveEmployee={removeEmployeeAdmin}
              onUpdateDay={updateDayPunch}
              onToggleHoliday={toggleHoliday}
              onExportBackup={exportBackup}
              onImportBackup={importBackup}
              onReviewEmployee={reviewEmployee}
              onMoveEmployee={moveEmployeeAdmin}
              onSetEmployeeArchived={setEmployeeArchived}
              companyLocation={companyLocation}
              onSaveLocation={saveCompanyLocation}
              onClearLocation={clearCompanyLocation}
              otMultiplier={otMultiplier}
              onSaveOtMultiplier={saveOtMultiplier}
              salary={salary}
              onSaveSalary={saveSalaryRecord}
              declaration={declaration}
              onSaveDeclaration={saveDeclaration}
              salaryVisible={salaryVisible}
              onSaveSalaryVisible={saveSalaryVisible}
              onRepublishSalary={republishSalary}
              busy={busy}
            />
          </>
        ) : sessionEmp && sessionEmp.status === "pending" ? (
          <>
            <Toast msg={toast} tone={toastTone} />
            <PendingView emp={sessionEmp} />
          </>
        ) : (
          <>
            <div style={{ display: "flex", background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 4, marginBottom: 16 }}>
              {[["punch", "打卡"], ["admin", "我的紀錄"], ...(salaryVisible ? [["salary", "薪資"]] : [])].map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  style={{
                    flex: 1,
                    padding: "10px 0",
                    borderRadius: 7,
                    border: "none",
                    cursor: "pointer",
                    fontSize: 14,
                    fontWeight: 600,
                    fontFamily: "'IBM Plex Sans', sans-serif",
                    background: tab === key ? COLORS.brassSoft : "transparent",
                    color: tab === key ? COLORS.brass : COLORS.textMuted,
                    transition: "all 0.15s",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <Toast msg={toast} tone={toastTone} />

            {tab === "punch" ? (
              <PunchView
                now={now}
                sessionEmp={sessionEmp}
                nextAction={nextAction}
                sessionCounts={todaySessionCounts}
                doPunch={doPunch}
                busy={busy}
                todayPunches={employeePunchesToday}
                locationRestricted={!!(companyLocation && companyLocation.radius)}
              />
            ) : tab === "salary" && salaryVisible ? (
              <EmployeeSalaryTab name={sessionEmp.name} pw={sessionPw} />
            ) : (
              <AdminView employees={employees} punches={punches} holidays={holidays} otMultiplier={otMultiplier} lockedEmployeeId={sessionEmp.id} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function PunchView({ now, sessionEmp, nextAction, sessionCounts, doPunch, busy, todayPunches, locationRestricted }) {
  const [selected, setSelected] = useState(null);
  const options = halfHourOptions(now);
  // 上班打卡：超過 6 分鐘的前一個半點停用（下班不限制）
  const isAllowed = (m) => canPickEarlierSlot(nextAction, now, m);
  const hasBlocked = options.some((opt) => !isAllowed(opt.minutes));
  // 已選的時間在等待中變成不可選時，取消選取
  useEffect(() => {
    if (selected != null && !canPickEarlierSlot(nextAction, now, selected)) setSelected(null);
  }, [selected, nextAction, now]);
  const isOutNext = nextAction === "out";
  const done = nextAction === null;
  const actionLabel = isOutNext ? "下班打卡" : "上班打卡";
  const accentColor = isOutNext ? COLORS.red : COLORS.brass;
  const accentSoft = isOutNext ? COLORS.redSoft : COLORS.brassSoft;
  const accentBorder = isOutNext ? "#A9584B" : COLORS.brass;

  const { inCount = 0, outCount = 0 } = sessionCounts || {};
  let statusText = "未上班";
  if (done) statusText = "今日已完成打卡";
  else if (isOutNext) statusText = inCount > 1 ? "下午上班中" : "上班中";
  else if (inCount > 0 && inCount === outCount) statusText = "休息中（可再次上班打卡）";

  const confirm = () => {
    if (selected == null || done) return;
    doPunch(selected);
    setSelected(null);
  };

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <SplitFlapClock now={now} />
        <div style={{ textAlign: "center", fontSize: 13, color: COLORS.textFaint, marginTop: 8 }}>
          {fmtDateLabel(now)} · 打卡採整點／半點制 · 一天可打兩次上下班
        </div>
        {locationRestricted && (
          <div style={{ textAlign: "center", fontSize: 11, color: COLORS.brass, marginTop: 4 }}>
            📍 打卡時需在公司範圍內，並允許定位權限
          </div>
        )}
      </div>

      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        background: isOutNext ? COLORS.greenSoft : COLORS.panel,
        border: `1px solid ${isOutNext ? "#3E5A4C" : COLORS.border}`,
        borderRadius: 10, padding: "12px 14px", marginBottom: 18,
      }}>
        <div>
          <div style={{ fontSize: 13, color: COLORS.textMuted }}>目前狀態</div>
          <div style={{ fontSize: 16, fontWeight: 600, color: done ? COLORS.textMuted : (isOutNext ? COLORS.green : COLORS.textMuted) }}>
            {statusText}
          </div>
        </div>
        <div style={{ fontSize: 13, color: COLORS.textFaint }}>{sessionEmp.name}</div>
      </div>

      {done ? (
        <div style={{
          textAlign: "center", padding: "20px 14px", marginBottom: 22,
          background: COLORS.panel, border: `1px solid ${COLORS.border}`,
          borderRadius: 12, fontSize: 13, color: COLORS.textMuted,
        }}>
          今天的上下班（含中午休息）都已經打過卡了，明天再來吧。
        </div>
      ) : (
        <>
          <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8, letterSpacing: 1 }}>
            選擇 {actionLabel} 時間
          </div>
          <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
            {options.map((opt) => {
              const isSel = selected === opt.minutes;
              const blocked = !isAllowed(opt.minutes);
              return (
                <button
                  key={opt.minutes}
                  onClick={() => setSelected(opt.minutes)}
                  disabled={busy || blocked}
                  style={{
                    flex: 1,
                    padding: "18px 0",
                    borderRadius: 14,
                    border: `2px solid ${isSel ? accentBorder : COLORS.border}`,
                    background: isSel ? accentSoft : COLORS.panel,
                    color: isSel ? accentColor : (blocked ? COLORS.textFaint : COLORS.textMuted),
                    fontFamily: "'Space Mono', monospace",
                    fontSize: 22,
                    fontWeight: 700,
                    cursor: busy || blocked ? "default" : "pointer",
                    opacity: blocked ? 0.35 : (busy ? 0.6 : 1),
                    textDecoration: blocked ? "line-through" : "none",
                  }}
                >
                  {pad2(opt.h)}:{pad2(opt.m)}
                </button>
              );
            })}
          </div>
          {hasBlocked && (
            <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: -6, marginBottom: 12 }}>
              上班超過 6 分鐘不能選前一個時間
            </div>
          )}

          <button
            onClick={confirm}
            disabled={busy || selected == null}
            style={{
              width: "100%",
              padding: "16px 0",
              borderRadius: 14,
              border: "none",
              background: selected == null ? COLORS.panelRaised : accentColor,
              color: selected == null ? COLORS.textFaint : "#1B1A17",
              fontSize: 16,
              fontWeight: 700,
              letterSpacing: 1,
              cursor: busy || selected == null ? "default" : "pointer",
              opacity: busy ? 0.6 : 1,
              marginBottom: 22,
            }}
          >
            確定{actionLabel}
          </button>
        </>
      )}

      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8, letterSpacing: 1 }}>
        今日紀錄
      </div>
      <LedgerCard>
        {todayPunches.length === 0 ? (
          <div style={{ padding: "16px 14px", fontSize: 13, color: COLORS.textFaint }}>
            今天還沒有打卡紀錄
          </div>
        ) : (
          todayPunches.map((p, i) => (
            <div
              key={p.id}
              style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                padding: "10px 14px",
                borderTop: i === 0 ? "none" : `1px dashed ${COLORS.borderSoft}`,
              }}
            >
              <span style={{ fontSize: 13, color: p.type === "in" ? COLORS.green : COLORS.red }}>
                {p.type === "in" ? "上班" : "下班"}
              </span>
              <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 14, color: COLORS.text }}>
                {fmtHM(new Date(p.ts))}
              </span>
            </div>
          ))
        )}
      </LedgerCard>
    </div>
  );
}

// ---- 管理紀錄：考勤卡樣式 ----

function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

function buildDayCell(dayPunches) {
  const sorted = [...dayPunches].sort((a, b) => a.ts - b.ts);
  const ins = sorted.filter((p) => p.type === "in");
  const outs = sorted.filter((p) => p.type === "out");

  // 一天最多兩個時段（上午一次、下午一次，中間可休息）：依打卡順序對應到上午／下午欄位。
  // actualTs 為員工實際按下打卡的當下時間（可能與選的半點時間不同），供管理員比對。
  const am = {
    inTs: ins[0]?.ts ?? null, outTs: outs[0]?.ts ?? null,
    inActual: ins[0]?.actualTs ?? null, outActual: outs[0]?.actualTs ?? null,
  };
  const pm = {
    inTs: ins[1]?.ts ?? null, outTs: outs[1]?.ts ?? null,
    inActual: ins[1]?.actualTs ?? null, outActual: outs[1]?.actualTs ?? null,
  };

  const sessionMin = (inTs, outTs) => (inTs && outTs && outTs > inTs ? (outTs - inTs) / 60000 : 0);
  const subtotalMin = sessionMin(am.inTs, am.outTs) + sessionMin(pm.inTs, pm.outTs);

  return { am, pm, subtotalMin };
}

function fmtCell(ts) {
  return ts ? fmtHM(new Date(ts)) : "";
}

// 考勤表格的時間欄：顯示員工選的（半點）時間；管理員檢視時，若「實際按打卡的當下時間」與其不同，
// 下方以小字標出「實 HH:MM」，方便比對、防止員工亂打卡。（管理員手動補登的紀錄沒有實際時間，不顯示）
function PunchTimeCell({ selTs, actualTs, showActual }) {
  if (!selTs) return null;
  const sel = fmtHM(new Date(selTs));
  const showReal = showActual && actualTs && fmtHM(new Date(actualTs)) !== sel;
  return (
    <>
      <div>{sel}</div>
      {showReal && (
        <div style={{ fontSize: 8, color: "#B23B2E", fontWeight: 400 }}>實 {fmtHM(new Date(actualTs))}</div>
      )}
    </>
  );
}

function fmtSubtotal(min) {
  if (!min) return "";
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h}:${pad2(m)}` : `${h}:00`;
}

// 供畫面表格與 CSV 匯出共用：判斷某一天是否為假日（覆寫表優先於自動偵測）
function resolveHolidayFor(dateKey, overrides) {
  const auto = isAutoHoliday(dateKey);
  const override = (overrides || {})[dateKey];
  return { isHoliday: override !== undefined ? override : auto, autoDetected: auto };
}

// 算出某位員工某個月每一天的打卡與工時（含假日 ×2、平日超時倍率），
// 抽成獨立函式讓「畫面上的考勤卡」與「CSV 匯出／全員彙總」共用同一套計算邏輯
function computeMonthRows(emp, punches, year, month, multiplier, overrides) {
  if (!emp) return [];
  const total = daysInMonth(year, month);
  const out = [];
  for (let day = 1; day <= total; day++) {
    const key = `${year}-${pad2(month)}-${pad2(day)}`;
    const dayPunches = punches.filter(
      (p) => p.employeeId === emp.id && fmtDateKey(new Date(p.ts)) === key
    );
    const cell = buildDayCell(dayPunches);
    const { isHoliday, autoDetected } = resolveHolidayFor(key, overrides);
    let displayMin, otMin;
    if (isHoliday) {
      displayMin = cell.subtotalMin * 2;
      otMin = 0;
    } else {
      const baseMin = Math.min(cell.subtotalMin, 480);
      otMin = Math.max(cell.subtotalMin - 480, 0);
      displayMin = baseMin + otMin * multiplier;
    }
    out.push({ day, dateKey: key, ...cell, isHoliday, autoDetected, displayMin, otMin });
  }
  return out;
}

// 把工時（分鐘）換成以「小時」為單位的數字，去掉多餘的小數尾數：
// 480 分 -> "8"、510 分 -> "8.5"、其餘（含倍率計算）最多保留兩位小數（例如 "1.34"）
function minToHours(min) {
  return String(Math.round((min / 60) * 100) / 100);
}

// CSV 欄位跳脫：含逗號、雙引號或換行時用雙引號包起來
function escapeCsv(v) {
  const s = String(v == null ? "" : v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// 把二維陣列組成 CSV 並觸發下載；開頭加上 UTF-8 BOM，確保 Excel 正確顯示中文
function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map(escapeCsv).join(",")).join("\r\n");
  const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const WEEKDAY_SHORT = ["日", "一", "二", "三", "四", "五", "六"];

function optionRowStyle(active) {
  return {
    padding: "7px 10px", fontSize: 12, cursor: "pointer",
    background: active ? COLORS.cardBlueSoft : "#fff",
    color: "#1E2A33",
  };
}

function TimeSelect({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0 });
  const btnRef = useRef(null);
  const listRef = useRef(null);

  const openPicker = () => {
    const rect = btnRef.current.getBoundingClientRect();
    setCoords({ top: rect.bottom + 4, left: rect.left });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const el = listRef.current && listRef.current.querySelector('[data-val="12:00"]');
      if (el) el.scrollIntoView({ block: "center" });
    });
    const onDocDown = (e) => {
      if (
        listRef.current && !listRef.current.contains(e.target) &&
        btnRef.current && !btnRef.current.contains(e.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [open]);

  return (
    <>
      <button
        type="button"
        ref={btnRef}
        onClick={openPicker}
        style={{
          width: 88, padding: "6px 4px", borderRadius: 6, fontSize: 12,
          border: `1px solid ${COLORS.cardBlue}`, background: "#fff", color: value ? "#1E2A33" : "#8A94A0",
          textAlign: "center", cursor: "pointer",
        }}
      >
        {value || "未打卡"}
      </button>
      {open && (
        <div
          ref={listRef}
          style={{
            position: "fixed", top: coords.top, left: coords.left, zIndex: 999,
            maxHeight: 200, overflowY: "auto", background: "#fff",
            border: `1px solid ${COLORS.cardBlue}`, borderRadius: 6, width: 88,
            boxShadow: "0 6px 18px rgba(0,0,0,0.3)",
          }}
        >
          <div data-val="" onClick={() => { onChange(""); setOpen(false); }} style={optionRowStyle(value === "")}>
            未打卡
          </div>
          {HALF_HOUR_SLOTS.map((t) => (
            <div key={t} data-val={t} onClick={() => { onChange(t); setOpen(false); }} style={optionRowStyle(value === t)}>
              {t}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function DayEditRow({ row, colCount, onSave, onClose, onToggleHoliday, busy }) {
  const [amIn, setAmIn] = useState(fmtCell(row.am.inTs));
  const [amOut, setAmOut] = useState(fmtCell(row.am.outTs));
  const [pmIn, setPmIn] = useState(fmtCell(row.pm.inTs));
  const [pmOut, setPmOut] = useState(fmtCell(row.pm.outTs));

  const labelStyle = { fontSize: 11, color: COLORS.cardBlue };

  return (
    <tr>
      <td colSpan={colCount} style={{ background: COLORS.cardBlueSoft, padding: "8px 10px", border: `1px solid ${COLORS.cardLine}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, color: COLORS.cardBlue, minWidth: 34 }}>{row.day} 日</span>
          <span style={labelStyle}>上午</span>
          <TimeSelect value={amIn} onChange={setAmIn} />
          <span style={{ ...labelStyle, opacity: 0.6 }}>～</span>
          <TimeSelect value={amOut} onChange={setAmOut} />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
          <span style={{ ...labelStyle, minWidth: 34 }}>下午</span>
          <TimeSelect value={pmIn} onChange={setPmIn} />
          <span style={{ ...labelStyle, opacity: 0.6 }}>～</span>
          <TimeSelect value={pmOut} onChange={setPmOut} />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
          <button
            onClick={() => onSave({ amIn, amOut, pmIn, pmOut })}
            disabled={busy}
            style={{
              padding: "6px 12px", borderRadius: 6, border: "none",
              background: COLORS.cardBlue, color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer",
            }}
          >
            儲存
          </button>
          <button
            onClick={onClose}
            style={{ padding: "6px 10px", borderRadius: 6, border: `1px solid ${COLORS.cardLine}`, background: "#fff", color: "#5A6570", fontSize: 12, cursor: "pointer" }}
          >
            取消
          </button>
          <label style={{
            display: "flex", alignItems: "center", gap: 5, fontSize: 11,
            color: row.isHoliday ? COLORS.cardRedText : COLORS.cardBlue,
            fontWeight: row.isHoliday ? 700 : 400,
            width: "100%", marginTop: 2,
          }}>
            <input
              type="checkbox"
              checked={!!row.isHoliday}
              onChange={(e) => onToggleHoliday(row.dateKey, e.target.checked)}
              style={{ accentColor: COLORS.cardRedText }}
            />
            國定假日（工時 ×2）
            {row.autoDetected && <span style={{ opacity: 0.7, fontWeight: 400 }}>（系統自動偵測，可取消勾選覆寫）</span>}
          </label>
        </div>
      </td>
    </tr>
  );
}

const SALARY_INPUT_STYLE = { width: 120, padding: "7px 9px", borderRadius: 7, background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 14, outline: "none", textAlign: "right", fontFamily: "'Space Mono', monospace" };
// 選人／選月份用的小按鈕（on＝已選）
const chipStyle = (on) => ({ padding: "6px 10px", borderRadius: 7, fontSize: 12, cursor: "pointer", border: `1px solid ${on ? COLORS.brass : COLORS.border}`, background: on ? COLORS.brassSoft : "none", color: on ? COLORS.brass : COLORS.textMuted });

// 這兩個列元件放在模組層級（不要定義在 SalaryPanel 內部）。因為主畫面每秒會更新時鐘而重繪，
// 若元件定義在內部，每次重繪都會產生新的元件型別 → 輸入框被重新掛載 → 手機鍵盤被收起。
function SalaryNumRow({ label, hint, value, onChange, readOnly = false }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "7px 0", borderBottom: `1px solid ${COLORS.border}` }}>
      <span style={{ fontSize: 13, color: COLORS.textMuted }}>
        {label}{hint ? <span style={{ fontSize: 10, color: COLORS.textFaint, marginLeft: 6 }}>{hint}</span> : null}
      </span>
      <input aria-label={label} type="number" inputMode="decimal" value={value} readOnly={readOnly} onChange={onChange ? (e) => onChange(e.target.value) : undefined} style={SALARY_INPUT_STYLE} />
    </div>
  );
}

function SalaryTotalRow({ label, value, strong }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "9px 0" }}>
      <span style={{ fontSize: strong ? 14 : 13, color: strong ? COLORS.brass : COLORS.text, fontWeight: 700 }}>{label}</span>
      <span style={{ fontFamily: "'Space Mono', monospace", fontSize: strong ? 18 : 15, fontWeight: 700, color: strong ? COLORS.brass : COLORS.text }}>{Number(value).toLocaleString()}</span>
    </div>
  );
}

// 原始檔案（薪資 Excel）的固定欄位初始值，依姓名對應，作為「尚未設定過的員工」每月預設。
// 涵蓋：職務（月薪＝月薪制）、時薪單價、加班時薪（全員 263）、職務加級、特別獎金、勞保、健保。
// 員工一旦在系統內按過「儲存」，就以儲存的固定設定為準，不再套用這裡的預設。
const SEED_DEFAULTS = {
  "許嘉晏": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 758,  healthIns: 470 },
  "李明諺": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 429,  healthIns: 447 },
  "林毅傑": { position: "月薪", hourlyRate: 30000, otRate: 263, dutyAllowance: 7000, specialBonus: 2000, laborIns: 870,  healthIns: 540 },
  "韓建龍": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 758,  healthIns: 470 },
  "何嘉玲": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 758,  healthIns: 470 },
  "劉祐寧": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 758,  healthIns: 470 },
  "藍冠秉": { position: "",   hourlyRate: 196,   otRate: 263, dutyAllowance: 0,    specialBonus: 0,    laborIns: 0,    healthIns: 0 },
  // 張清清、林宸漢：依指示不帶任何預設（留白），由管理員自行填寫。
};

// ===== 薪資計算共用函式（模組層級純函式，供薪資表與「申報薪資表」共用同一套邏輯）=====
const salNum = (x) => { const n = Number(x); return isFinite(n) ? n : 0; };
const salRound2 = (n) => Math.round(n * 100) / 100;

function salaryHoursOf(e, punches, year, month, multiplier, overrides) {
  const rows = computeMonthRows(e, punches, year, month, multiplier, overrides);
  const bMin = rows.reduce((s, r) => s + (r.isHoliday ? r.subtotalMin * 2 : r.subtotalMin - r.otMin), 0);
  const oMin = rows.reduce((s, r) => s + r.otMin, 0);
  return { work: salRound2(bMin / 60), ot: salRound2(oMin / 60) };
}

// 實際投保金額（員工自付部分），依「生效月份」記錄；之後月份沿用，直到有更新的一筆。
// 來源：115 年 9 月勞保局投保明細（個人負擔保費）與健保署繳款單（自付保費合計）。
// 顏玉津、張清清、林義能依指示不填；陳冠源依 30,300 級距（勞保 758／健保 470）。
const OFFICIAL_INSURANCE = [
  { from: "2026-09", byName: {
    "許嘉晏": { laborIns: 1050, healthIns: 470 },
    "林毅傑": { laborIns: 870, healthIns: 470 },
    "林宸漢": { laborIns: 738, healthIns: 458 },
    "何嘉玲": { laborIns: 738, healthIns: 458 },
    "李明諺": { laborIns: 758, healthIns: 470 },
    "劉祐寧": { laborIns: 1002, healthIns: 470 },
    "韓建龍": { laborIns: 955, healthIns: 470 },
    "陳冠源": { laborIns: 758, healthIns: 470 },
  } },
];

function officialInsuranceFor(name, ym) {
  let hit = null;
  for (const t of OFFICIAL_INSURANCE) {
    if (t.from <= ym && t.byName[name]) hit = { from: t.from, ...t.byName[name] };
  }
  return hit;
}

// 金額設定取當月紀錄／固定設定；工時一律取最新考勤（包含舊版曾固定時數的紀錄）。
function salaryEffectiveRecord(e, salary, punches, year, month, multiplier, overrides, carwashData) {
  // 洗車紀錄表算出的當月洗車獎金（沒有紀錄時為 null）
  const cwBonus = carwashBonusOf(carwashData, e.id);
  const ym = `${year}-${pad2(month)}`;
  const empSal = (salary || {})[e.id] || {};
  const att = salaryHoursOf(e, punches, year, month, multiplier, overrides);
  const saved = empSal[ym];
  const d = empSal.defaults || {};
  const seed = SEED_DEFAULTS[e.name] || {};
  const pick = (dv, sv, fb) => (dv != null ? dv : (sv != null ? sv : fb));
  // 勞保／健保「逐月獨立」：該月有存就用該月；沒存則預填「上一個有存過的月份」的值，再沒有才用固定設定／預設。
  const prevKey = Object.keys(empSal).filter((k) => /^\d{4}-\d{2}$/.test(k) && k < ym && empSal[k] && (empSal[k].laborIns != null || empSal[k].healthIns != null)).sort().pop();
  const prev = prevKey ? empSal[prevKey] : {};
  // 勞保局／健保署的實際金額（依月份生效）；該月沒手動存過時優先採用，
  // 但若管理員在生效月份之後又存過新的勞健保，以管理員存的為準。
  const off = officialInsuranceFor(e.name, ym);
  const usePrev = prevKey && (!off || prevKey >= off.from);
  const dLabor = usePrev ? pick(prev.laborIns, pick(d.laborIns, seed.laborIns, 0), 0) : off ? off.laborIns : pick(d.laborIns, seed.laborIns, 0);
  const dHealth = usePrev ? pick(prev.healthIns, pick(d.healthIns, seed.healthIns, 0), 0) : off ? off.healthIns : pick(d.healthIns, seed.healthIns, 0);
  const dHourly = pick(d.hourlyRate, seed.hourlyRate, 0);
  const dDuty = pick(d.dutyAllowance, seed.dutyAllowance, 0);
  const dSpecial = pick(d.specialBonus, seed.specialBonus, 0);
  const dPos = pick(d.position, seed.position, "");
  const rawPos = saved && saved.position != null ? saved.position : dPos;
  const pos = rawPos === "站長" ? "月薪" : rawPos; // 舊資料「站長」一律視為「月薪」（僅改名稱）
  const chief = pos === "月薪";
  const dOtRate = pick(d.otRate, seed.otRate, (dHourly ? Math.round(dHourly * multiplier) : 0));
  if (saved) {
    return {
      position: pos,
      workHours: chief ? 1 : att.work,
      hourlyRate: saved.hourlyRate != null ? saved.hourlyRate : dHourly,
      otHours: chief ? 0 : att.ot,
      otRate: saved.otRate != null ? saved.otRate : dOtRate,
      // 存過非 0 的洗車獎金以存的為準；否則跟隨洗車紀錄表
      carWash: saved.carWash ? saved.carWash : (cwBonus ?? 0),
      dutyAllowance: saved.dutyAllowance != null ? saved.dutyAllowance : dDuty,
      specialBonus: saved.specialBonus != null ? saved.specialBonus : dSpecial,
      laborIns: saved.laborIns != null ? saved.laborIns : dLabor,
      healthIns: saved.healthIns != null ? saved.healthIns : dHealth,
      advance: saved.advance || 0,
    };
  }
  return {
    position: pos,
    workHours: chief ? 1 : att.work, hourlyRate: dHourly,
    otHours: chief ? 0 : att.ot, otRate: dOtRate,
    carWash: cwBonus ?? 0, dutyAllowance: dDuty, specialBonus: dSpecial,
    laborIns: dLabor, healthIns: dHealth, advance: 0,
  };
}

// 應發金額四捨五入到整數元（半小時加班×單數加班時薪會出現 .5）；備註＝實發無條件進位到百元
function salaryCalc(rec) {
  const gross = Math.round(salNum(rec.workHours) * salNum(rec.hourlyRate) + salNum(rec.otHours) * salNum(rec.otRate)
    + salNum(rec.carWash) + salNum(rec.dutyAllowance) + salNum(rec.specialBonus));
  const net = gross - salNum(rec.laborIns) - salNum(rec.healthIns) - salNum(rec.advance);
  return { gross, net, netRounded: Math.ceil(net / 100) * 100 };
}

// 列印報表：iPhone Safari 不支援呼叫 iframe 的 print()（按了沒反應），改把報表放進主畫面再列印整頁。
// 報表先放在畫面外、照紙張寬度排版並執行報表自己的 fitPages 縮放；列印時只顯示報表，印完移除。
function mountReport(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const css = Array.from(doc.querySelectorAll("style")).map((x) => x.textContent).join("\n");
  const landscape = /@page\s*\{[^}]*landscape/.test(css);
  document.getElementById("tc-print-root")?.remove();
  document.getElementById("tc-print-style")?.remove();
  const style = document.createElement("style");
  style.id = "tc-print-style";
  style.textContent = css.replace(/(^|[}\s,])(html|body)(?=\s*[{,])/g, "$1#tc-print-root") +
    `\n#tc-print-root{position:absolute;left:-10000px;top:0;width:${landscape ? 281 : 198}mm;background:#fff;}` +
    "\n@media print{html,body{background:#fff!important;height:auto!important;overflow:visible!important;}" +
    "body>*:not(#tc-print-root){display:none!important;}#tc-print-root{position:static!important;left:auto!important;}}";
  const root = document.createElement("div");
  root.id = "tc-print-root";
  root.innerHTML = doc.body.innerHTML;
  root.querySelectorAll("script").forEach((x) => x.remove());
  document.head.appendChild(style);
  document.body.appendChild(root);
  // 執行報表自己的縮放程式，只讓它看得到報表（document 換成報表範圍、window.onload 不動到主畫面）
  const code = Array.from(doc.querySelectorAll("script")).map((x) => x.textContent).join("\n");
  if (/function fitPages/.test(code)) {
    try { new Function("document", "window", code + "\nfitPages();")({ querySelectorAll: (q) => root.querySelectorAll(q) }, {}); } catch (e) { /* 縮放失敗仍照原尺寸列印 */ }
  }
  return { root, style };
}

function printReportHtml(html) {
  const { root, style } = mountReport(html);
  const cleanup = () => { window.removeEventListener("afterprint", cleanup); root.remove(); style.remove(); };
  window.addEventListener("afterprint", cleanup);
  setTimeout(() => window.print(), 50);
}

// 報表改用「全螢幕覆蓋層＋iframe」顯示，而不是開新分頁：手機 Safari 開新分頁後沒有返回鍵、回不去。
// 覆蓋層頂端固定「返回」與「列印」鈕，返回只是把覆蓋層移除，回到原本的系統畫面。
function showReportOverlay(html) {
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:fixed;inset:0;z-index:99999;background:#fff;display:flex;flex-direction:column;";
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;gap:8px;justify-content:center;padding:calc(env(safe-area-inset-top,0px) + 8px) 8px 8px;background:#fff;border-bottom:1px solid #ccc;";
  const mk = (t) => { const b = document.createElement("button"); b.textContent = t; b.style.cssText = "padding:10px 24px;font-size:16px;border:1px solid #999;border-radius:8px;background:#f5f5f5;color:#111;"; return b; };
  const back = mk("← 返回"), pr = mk("🖨 列印 / 存成 PDF");
  const frame = document.createElement("iframe");
  frame.style.cssText = "flex:1;width:100%;border:0;background:#fff;";
  frame.srcdoc = html;
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  back.onclick = () => { document.body.style.overflow = prevOverflow; wrap.remove(); };
  if (isStandaloneApp()) {
    // 主畫面圖示打開的網頁 App 不能列印：先在手機上把報表做成 PDF，做好後按鈕改成「分享 / 列印 PDF」。
    // 分享選單一定要使用者親手按才會開，所以做 PDF 和分享分成兩步。
    let file = null;
    pr.disabled = true;
    pr.textContent = "PDF 製作中…";
    reportHtmlToPdf(html).then((f) => { file = f; pr.disabled = false; pr.textContent = "📤 分享 / 列印 PDF"; })
      .catch((e) => {
        pr.textContent = "PDF 製作失敗";
        const msg = e && e.message ? e.message : String(e);
        // 手機還開著舊版網站時，舊版要找的 PDF 工具檔已被新版取代，會載入失敗：重新載入網站就好
        if (/module|import|fetch/i.test(msg)) {
          alert("網站剛更新過，按「關閉」後會重新載入網站，請再按一次列印。");
          location.reload();
        } else {
          alert("PDF 製作失敗：" + msg);
        }
      });
    pr.onclick = () => { if (file) sharePdf(file).catch((e) => alert("無法分享 PDF：" + (e && e.message ? e.message : e))); };
  } else {
    pr.onclick = () => printReportHtml(html);
  }
  bar.append(back, pr);
  wrap.append(bar, frame);
  document.body.appendChild(wrap);
}

// ===== 申報薪資表：以「當月真實打卡」為基礎，刪掉部分已打卡的天數，使實發薪資落在 30500~34000，
// 產生一份「固定」的申報快照（存到後台，之後不再變動，除非按「再次調整」）。完全不動真實打卡/薪資資料。=====

// 在一組（依日期遞增排序）的保留天數中，挑一個要刪除的索引：優先刪「最長連續上班區段」的中間那天，
// 以打散連續、盡量避免連上 7 天。純函式、非隨機、結果可重現。
function declPickRemoveIndex(days) {
  if (!days.length) return -1;
  let bestStart = 0, bestLen = 1, curStart = 0, curLen = 1;
  for (let i = 1; i < days.length; i++) {
    if (days[i].day === days[i - 1].day + 1) curLen++;
    else { curStart = i; curLen = 1; }
    if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
  }
  return bestStart + Math.floor(bestLen / 2);
}

// 月薪職務的申報排班：回傳上班日（1-based，遞增）。固定休 restDays 天，任何連續上班不超過 maxRun 天。
// 休假日平均分散，並盡量排在沒有真實打卡的日子；結果固定（不隨機）。
function buildMonthlySchedule(real, daysInMonth, restDays, maxRun) {
  const realSet = new Set(real.map((r) => r.day));
  const rest = new Set();
  const R = Math.min(restDays, daysInMonth);
  for (let i = 0; i < R; i++) {
    const target = Math.round(((i + 0.5) * daysInMonth) / R); // 理想休假位置（1-based）
    let best = null;
    for (let off = 0; off < daysInMonth && best == null; off++) {
      for (const d of [target - off, target + off]) {
        if (d >= 1 && d <= daysInMonth && !rest.has(d) && !realSet.has(d)) { best = d; break; }
      }
      if (off > 2) break; // 附近找不到沒打卡的日子，就不強求
    }
    if (best == null) {
      for (let off = 0; off < daysInMonth && best == null; off++) {
        for (const d of [target - off, target + off]) {
          if (d >= 1 && d <= daysInMonth && !rest.has(d)) { best = d; break; }
        }
      }
    }
    rest.add(best);
  }
  // 保險：若仍有連續上班超過 maxRun，把該段最後一天和附近休假日對調，休假天數不變
  for (let pass = 0; pass < daysInMonth; pass++) {
    let run = 0, bad = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      run = rest.has(d) ? 0 : run + 1;
      if (run > maxRun) { bad = d; break; }
    }
    if (!bad) break;
    // 找一個移走後不會造成新超長段的休假日（離 bad 最遠的那個開始試）
    const cand = [...rest].sort((a, b) => Math.abs(b - bad) - Math.abs(a - bad));
    let moved = false;
    for (const c of cand) {
      rest.delete(c); rest.add(bad);
      let ok = true, r2 = 0;
      for (let d = 1; d <= daysInMonth; d++) { r2 = rest.has(d) ? 0 : r2 + 1; if (r2 > maxRun) { ok = false; break; } }
      if (ok) { moved = true; break; }
      rest.delete(bad); rest.add(c);
    }
    if (!moved) { rest.add(bad); break; } // 極端情況：多休一天也不超過連續上限
  }
  const days = [];
  for (let d = 1; d <= daysInMonth; d++) if (!rest.has(d)) days.push(d);
  return days;
}

// 某人最常見的上下班時間（用於沒有真實打卡的排班日）
function typicalTimes(real) {
  const mode = (arr, fb) => {
    const c = {}; let best = fb, n = 0;
    arr.filter(Boolean).forEach((v) => { c[v] = (c[v] || 0) + 1; if (c[v] > n) { n = c[v]; best = v; } });
    return best;
  };
  const tIn = mode(real.map((r) => r.in), "08:00");
  const tOut = mode(real.map((r) => r.out), "18:00");
  const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
  const mins = Math.max(0, toMin(tOut) - toMin(tIn));
  return { in: tIn, out: tOut, mins: mins || 600 };
}

// 產生某個月的申報快照：{ generatedAt, year, month, emps: { "<id>": { name, chief, days:[{day,wd,in,out,mins}], rec } } }
function buildDeclarationSnapshot(list, salary, punches, year, month, multiplier, overrides) {
  list = list.filter(isCurrentEmployee);
  const WD = ["日", "一", "二", "三", "四", "五", "六"];
  const daysInMonth = new Date(year, month, 0).getDate();
  const dow = (d) => WD[new Date(year, month - 1, d).getDay()];
  const HI = 34000;

  // 取某員工當月「真實有打卡」的每一天（含上下班時間與工時分鐘）
  const realDaysOf = (e) => {
    const rows = computeMonthRows(e, punches, year, month, multiplier, overrides);
    const out = [];
    rows.forEach((r) => {
      if (r.subtotalMin > 0) {
        const inTs = (r.am && r.am.inTs) || (r.pm && r.pm.inTs) || null;
        const outTs = (r.pm && r.pm.outTs) || (r.am && r.am.outTs) || null;
        out.push({
          day: r.day, wd: dow(r.day),
          in: inTs ? fmtHM(new Date(inTs)) : "",
          out: outTs ? fmtHM(new Date(outTs)) : "",
          mins: r.subtotalMin,
        });
      }
    });
    return out; // 已依日期遞增
  };

  const emps = {};
  list.forEach((e) => {
    const eff = salaryEffectiveRecord(e, salary, punches, year, month, multiplier, overrides);
    const chief = eff.position === "月薪";
    const real = realDaysOf(e);
    if (chief) {
      // 月薪職務：整月排班，固定月休 8 天，連續上班不超過 6 天。
      // 有真實打卡的日子用真實上下班時間；其餘上班日用此人最常見的上下班時間（沒有紀錄則 08:00–18:00）。
      const kept = buildMonthlySchedule(real, daysInMonth, 8, 6).map((day) => {
        const r = real.find((x) => x.day === day);
        if (r) return r;
        const t = typicalTimes(real);
        return { day, wd: dow(day), in: t.in, out: t.out, mins: t.mins };
      });
      const rec = { ...eff, dutyAllowance: 5000, specialBonus: 0, carWash: 600 + Math.floor(Math.random() * 401) }; // 申報用：職務加級 5000、特別獎金 0、洗車獎金隨機 600~1000
      emps[e.id] = { name: e.name, chief: true, days: kept, rec };
      return;
    }
    const H = salNum(eff.hourlyRate);
    if (H <= 0 || real.length === 0) return; // 未設時薪或無真實打卡者略過
    // 申報用洗車獎金：隨機 600~1000（只寫進這份固定的快照，不動真實薪資）；勞健保沿用該月原本的值
    const carWash = 600 + Math.floor(Math.random() * 401);
    const fixed = carWash + salNum(eff.dutyAllowance) + salNum(eff.specialBonus) - salNum(eff.laborIns) - salNum(eff.healthIns);
    const maxMins = ((HI - fixed) / H) * 60; // 實發不超過 34000 對應的工時上限（分鐘）
    const kept = real.slice();
    const totalMins = () => kept.reduce((s, d) => s + d.mins, 0);
    let guard = 0;
    while (totalMins() > maxMins && kept.length > 1 && guard++ < 400) kept.splice(declPickRemoveIndex(kept), 1);
    const rec = { ...eff, workHours: salRound2(totalMins() / 60), otHours: 0, carWash };
    emps[e.id] = { name: e.name, chief: false, days: kept, rec };
  });

  return { generatedAt: new Date().toISOString(), year, month, emps };
}

// 依「已固定的快照」列印（純渲染、不重算，確保每次看到同一份）。
function printDeclarationSnapshot(snap, year, month) {
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const emps = (snap && snap.emps) || {};
  const ids = Object.keys(emps);

  // 申報打卡紀錄：每位員工（含月薪職務）一張卡片，格狀擺入同一張 A4（沿用卡片框線樣式）
  const pcards = ids.map((id) => {
    const r = emps[id];
    const trs = (r.days || []).map((s) => `<tr><td>${month}/${s.day}</td><td>${s.wd}</td><td>${esc(s.in)}</td><td>${esc(s.out)}</td><td>${minToHours(salNum(s.mins))}</td></tr>`).join("");
    const totalH = minToHours((r.days || []).reduce((s, d) => s + salNum(d.mins), 0));
    return `<div class="pcard"><div class="pc-h">${esc(r.name)}（${r.chief ? "月薪" : "時薪"}）</div>
<table class="pct"><thead><tr><th>日期</th><th>週</th><th>上班</th><th>下班</th><th>時數</th></tr></thead>
<tbody>${trs}</tbody>
<tfoot><tr><th colspan="4">合計 ${(r.days || []).length} 天</th><td>${totalH}h</td></tr></tfoot></table></div>`;
  }).join("");

  // 申報薪資表（全部：月薪＋時薪員工），沿用薪資單卡片版面
  const scards = ids.map((id, i) => {
    const rec = emps[id].rec; const cc = salaryCalc(rec);
    const posLabel = rec.position === "站長" ? "月薪" : (rec.position || "一般");
    const items = [
      ["序號", i + 1], ["職務", posLabel], ["姓名", emps[id].name],
      ["工作時數", salNum(rec.workHours)], ["時薪單價", salNum(rec.hourlyRate)],
      ["加班時數", salNum(rec.otHours)], ["加班時薪", salNum(rec.otRate)],
      ["洗車獎金", salNum(rec.carWash)], ["職務加級", salNum(rec.dutyAllowance)], ["特別獎金", salNum(rec.specialBonus)],
      ["應發金額", cc.gross, "hl"], ["勞保", salNum(rec.laborIns)], ["健保", salNum(rec.healthIns)], ["借支", salNum(rec.advance)],
      ["實發金額", cc.net], ["簽章", ""], ["備註", cc.netRounded, "hl"],
    ];
    const trs = items.map(([k, v, cls]) => `<tr class="${cls || ""}"><th>${esc(k)}</th><td>${v === "" ? "&nbsp;" : esc(v)}</td></tr>`).join("");
    return `<table class="card">${trs}</table>`;
  }).join("");

  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${year}年${month}月申報薪資表</title>
<style>
@page { size: A4 portrait; margin: 6mm; }
* { box-sizing: border-box; }
body { font-family:"Microsoft JhengHei","PingFang TC","Heiti TC",sans-serif; color:#111; margin:0; padding:0; font-weight:bold; }
.page { width: 198mm; margin: 0 auto; }
.page + .page { page-break-before: always; }
.fit { transform-origin: top center; }
h1 { font-size:17px; text-align:center; margin:1px 0 8px; font-weight:bold; }
.pgrid { display:grid; grid-template-columns: repeat(3, 1fr); gap:8px 10px; }
.pcard { page-break-inside:avoid; }
.pc-h { font-size:12px; text-align:center; margin:0 0 2px; }
table.pct { border-collapse:collapse; width:100%; font-size:10px; }
table.pct th, table.pct td { border:1px solid #333; padding:1px 2px; text-align:center; line-height:1.3; }
table.pct thead th { background:#eee; }
table.pct tfoot th, table.pct tfoot td { background:#f3f3f3; }
.grid { display:grid; grid-template-columns: repeat(5, 1fr); column-gap:12px; row-gap:14px; }
table.card { border-collapse:collapse; width:100%; font-size:14px; font-weight:bold; page-break-inside:avoid; }
table.card th, table.card td { border:1px solid #333; padding:3px 3px; line-height:1.4; text-align:center; }
table.card th { background:#eee; white-space:nowrap; width:50%; }
table.card td { font-variant-numeric:tabular-nums; }
table.card tr.hl th, table.card tr.hl td { background:#f3f3f3; }
.noprint { text-align:center; margin-top:12px; }
@media print { .noprint { display:none; } }
</style></head>
<body>
<div class="page"><div class="fit"><h1>${year} 年 ${month} 月　申報打卡紀錄</h1>
<div class="pgrid">${pcards || '<div>（無可申報的時薪員工）</div>'}</div></div></div>
<div class="page"><div class="fit"><h1>${year} 年 ${month} 月　申報薪資表</h1>
<div class="grid">${scards}</div></div></div>
<div class="noprint"><button onclick="window.print()" style="padding:8px 22px;font-size:14px;cursor:pointer;">列印 / 存成 PDF</button></div>
<script>
// 自動縮放：量測每一頁內容高度，超過單頁可列印範圍就等比例縮小，確保每頁都印在同一張。
function fitPages(){
  var TARGET = 940;
  var list = document.querySelectorAll('.fit');
  for (var i=0;i<list.length;i++){
    var el=list[i], h=el.offsetHeight;
    if (h>TARGET){ var s=TARGET/h; el.style.transform='scale('+s+')'; el.parentNode.style.height=Math.ceil(h*s)+'px'; }
    else { el.parentNode.style.height=h+'px'; }
  }
}
window.onload=function(){setTimeout(function(){fitPages();},500);};
</script>
</body></html>`;
  showReportOverlay(html);
}

// 薪資表：選員工＋月份，工作/加班時數自動帶入該月考勤。時薪、加班時薪、勞保、健保、職務為
// 「每位員工的固定設定」（存一次後每月自動預設）；洗車獎金等每月變動項目逐月填。
function SalaryPanel({ employees, punches, holidays, otMultiplier, salary, onSaveSalary }) {
  employees = employees.filter(isCurrentEmployee);
  const multiplier = otMultiplier ?? 2;
  const overrides = holidays || {};
  const today = new Date();
  const [employeeId, setEmployeeId] = useState(employees[0]?.id || "");
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  // 列印總表先選人再印：預設全部（null），網頁開著時記住上次選的人
  const [picking, setPicking] = useState(false);
  const [printIds, setPrintIds] = useState(null);
  const printPeople = printIds ? employees.filter((e) => printIds.includes(e.id)) : employees;
  const togglePrint = (id) => {
    const ids = printPeople.map((e) => e.id);
    setPrintIds(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
  };

  useEffect(() => {
    if (!employees.some((e) => e.id === employeeId)) setEmployeeId(employees[0]?.id || "");
  }, [employees, employeeId]);

  const emp = employees.find((e) => e.id === employeeId);
  const ym = `${year}-${pad2(month)}`;
  const num = (x) => { const n = Number(x); return isFinite(n) ? n : 0; };

  const attendance = useMemo(() => (emp ? salaryHoursOf(emp, punches, year, month, multiplier, overrides) : { work: 0, ot: 0 }), [emp, punches, year, month, multiplier, holidays]);
  const { data: carwashData } = useCarwash(ym);
  const cwBonus = carwashBonusOf(carwashData, employeeId);
  const effectiveRecord = (e, cw = carwashData) => salaryEffectiveRecord(e, salary, punches, year, month, multiplier, overrides, cw);
  // 列印／匯出前重新讀洗車紀錄表：表是在 Google 試算表直接填的，網站先前讀到的可能是舊的或空的。
  // 讀取要幾秒，期間停用列印／匯出鈕，避免連按開出好幾個報表。
  const [readingCw, setReadingCw] = useState(false);
  const freshCarwash = async () => {
    setReadingCw(true);
    let cw;
    try { cw = await loadCarwash(ym, true); }
    catch (e) { alert("洗車紀錄讀取失敗，洗車獎金先用目前畫面上的資料：" + ((e && e.message) || e)); return carwashData; }
    finally { setReadingCw(false); }
    // 讀不到時講清楚原因，不要默默印出 0；一次說完（iPhone 每個提示都要按一次）
    const warn = [];
    if (!cw) warn.push(`試算表裡找不到「洗車 ${ym}」分頁（洗車與日期中間一個空格），沒有手動填洗車獎金的人會是 0。`);
    else if (!Object.keys(cw.units || {}).length) warn.push(`「洗車 ${ym}」分頁裡沒有任何人的洗車數量，沒有手動填洗車獎金的人會是 0。`);
    if (cw && cw.unknown && cw.unknown.length) warn.push(`洗車表上這些姓名對不到員工名單，洗車獎金沒算進去：${cw.unknown.join("、")}（姓名要和網站上的完全一樣）`);
    if (warn.length) alert(warn.join("\n\n"));
    return cw;
  };

  // 只在「該員工的薪資內容真的改變」時才重設表單（用內容字串比對，而非物件參照）。
  // 這樣每 6 秒輪詢即使產生新的 salary 物件，只要內容沒變就不會把使用者還沒儲存的輸入清掉。
  const empSalSig = JSON.stringify((salary || {})[employeeId] || {});
  useEffect(() => {
    if (!emp) { setForm(null); return; }
    const rec = effectiveRecord(emp);
    // 空的（或為 0 的）欄位一律留白，不預填 0；計算時 num("") 仍當 0，總額不受影響。
    const s = (v) => (v == null || v === "" || Number(v) === 0 ? "" : String(v));
    setForm({
      position: s(rec.position), hourlyRate: s(rec.hourlyRate),
      otRate: s(rec.otRate), carWash: s(rec.carWash),
      dutyAllowance: s(rec.dutyAllowance), specialBonus: s(rec.specialBonus),
      laborIns: s(rec.laborIns), healthIns: s(rec.healthIns), advance: s(rec.advance),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeId, ym, empSalSig, cwBonus]);

  const calc = salaryCalc;

  const setF = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    if (!emp || !form || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    // 工時永遠由考勤推導；null 相容舊版資料格式，不再儲存結算時數。
    const record = {
      position: form.position || "",
      workHours: null, hourlyRate: num(form.hourlyRate),
      otHours: null, otRate: num(form.otRate),
      // 與洗車紀錄表算出的金額相同時存 null（跟隨洗車表，之後補登會自動更新）
      carWash: cwBonus != null && num(form.carWash) === cwBonus ? null : num(form.carWash), dutyAllowance: num(form.dutyAllowance), specialBonus: num(form.specialBonus),
      laborIns: num(form.laborIns), healthIns: num(form.healthIns), advance: num(form.advance),
    };
    // 固定設定 → 存成該員工的每月預設，之後每個月自動帶入（含職務加級、特別獎金）
    const defaults = {
      position: record.position, hourlyRate: record.hourlyRate, otRate: record.otRate,
      laborIns: record.laborIns, healthIns: record.healthIns,
      dutyAllowance: record.dutyAllowance, specialBonus: record.specialBonus,
    };
    try {
      await onSaveSalary(emp.id, ym, record, defaults);
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  // 職務下拉：選「月薪」時自動改成月薪制（時數 1、月薪預設 30000、無時薪加班）
  const changePosition = (v) => {
    setForm((f) => {
      const next = { ...f, position: v };
      if (v === "月薪") {
        if (num(f.hourlyRate) < 1000) next.hourlyRate = "30000";
      }
      return next;
    });
  };

  // 薪資總表：比照原本 Excel「列印」分頁——每位員工一張直式薪資單、並排成格狀，A4 直式一次印出（也可存 PDF）。
  // 只印選到的人；洗車只帶入每人的洗車獎金（台數明細在報表分頁的「洗車統計」另外印）
  const printSalarySummary = async (people) => {
    const cw = await freshCarwash();
    const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // 頁尾合計（只算印出的人）：總薪資＝每人備註（實發進位到百元）加總；鈔票張數每人分開換再加總（每人一個薪資袋，一張 1000 不能拆給兩個人）
    let total = 0;
    const bills = { 1000: 0, 500: 0, 100: 0 };
    const cards = people.map((e) => {
      const rec = effectiveRecord(e, cw);
      const cc = calc(rec);
      let pay = Math.max(0, cc.netRounded);
      total += pay;
      for (const b of [1000, 500, 100]) { bills[b] += Math.floor(pay / b); pay %= b; }
      const rows = [
        ["薪資月份", `${year}/${month}`], ["職務", rec.position || "一般"], ["姓名", e.name],
        ["工作時數", num(rec.workHours)], ["時薪單價", num(rec.hourlyRate)],
        ["加班時數", num(rec.otHours)], ["加班時薪", num(rec.otRate)],
        ["洗車獎金", num(rec.carWash)], ["職務加級", num(rec.dutyAllowance)], ["特別獎金", num(rec.specialBonus)],
        ["應發金額", cc.gross, "hl"], ["勞保", num(rec.laborIns)], ["健保", num(rec.healthIns)], ["借支", num(rec.advance)],
        ["實發金額", cc.net], ["簽章", ""], ["備註", cc.netRounded, "hl"],
      ];
      const trs = rows.map(([k, v, cls]) => `<tr class="${cls || ""}"><th>${esc(k)}</th><td>${v === "" ? "&nbsp;" : esc(v)}</td></tr>`).join("");
      return `<table class="card">${trs}</table>`;
    }).join("");
    showReportOverlay(printDocHtml(`${year}年${month}月薪資表`, `<div class="page"><div class="fit">
<h1>${year} 年 ${month} 月　薪資表</h1>
<div class="grid">${cards}</div>
<table class="sum"><tr><th>總薪資（備註合計）</th><th>1000 元</th><th>500 元</th><th>100 元</th></tr>
<tr><td>${total.toLocaleString("en-US")}</td><td>${bills[1000]} 張</td><td>${bills[500]} 張</td><td>${bills[100]} 張</td></tr></table>
</div></div>`));
  };

  const exportSalaryCsv = async () => {
    const cw = await freshCarwash();
    const header = ["序號", "姓名", "職務", "工作時數", "時薪單價", "加班時數", "加班時薪", "洗車獎金", "職務加級", "特別獎金", "應發金額", "勞保", "健保", "借支", "實發金額"];
    const body = employees.map((e, i) => {
      const rec = effectiveRecord(e, cw);
      const cc = calc(rec);
      return [i + 1, e.name, rec.position || "", num(rec.workHours), num(rec.hourlyRate), num(rec.otHours), num(rec.otRate), num(rec.carWash), num(rec.dutyAllowance), num(rec.specialBonus), cc.gross, num(rec.laborIns), num(rec.healthIns), num(rec.advance), cc.netRounded];
    });
    downloadCsv(`薪資_${year}-${pad2(month)}.csv`, [[`${year}年${month}月　薪資表`], [], header, ...body]);
  };

  if (!employees.length) {
    return <div style={{ textAlign: "center", padding: "40px 0", color: COLORS.textMuted, fontSize: 13 }}>尚無員工帳號</div>;
  }
  if (!form) return null;

  // 即時計算工時，不透過重設表單同步，避免補登／輪詢清掉未儲存的獎金與扣款。
  const liveRecord = { ...form, workHours: form.position === "月薪" ? 1 : attendance.work, otHours: form.position === "月薪" ? 0 : attendance.ot };
  const c = calc(liveRecord);
  const selStyle = { flex: 1, padding: "9px 10px", borderRadius: 8, background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none" };

  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <select disabled={saving} value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} style={{ ...selStyle, flex: 1.4 }}>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
        <select disabled={saving} value={month} onChange={(e) => setMonth(Number(e.target.value))} style={selStyle}>
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m} 月</option>)}
        </select>
        <select disabled={saving} value={year} onChange={(e) => setYear(Number(e.target.value))} style={selStyle}>
          {[today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1].map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>

      <fieldset disabled={saving} style={{ minWidth: 0, margin: "0 0 12px", background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: "12px 14px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: COLORS.text }}>{emp?.name} 薪資單</span>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 12, color: COLORS.textFaint }}>{year} 年 {month} 月</span>
            <button onClick={save} disabled={saving} style={{ padding: "6px 14px", borderRadius: 8, border: "none", background: COLORS.brass, color: "#20160b", fontSize: 13, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>
              {saving ? "儲存中…" : "💾 儲存"}
            </button>
          </div>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "7px 0", borderBottom: `1px solid ${COLORS.border}` }}>
          <span style={{ fontSize: 13, color: COLORS.textMuted }}>職務 <span style={{ fontSize: 10, color: COLORS.textFaint }}>固定</span></span>
          <select disabled={saving} value={form.position} onChange={(e) => changePosition(e.target.value)} style={{ ...SALARY_INPUT_STYLE, textAlign: "left", fontFamily: "inherit", width: 130 }}>
            <option value="">一般</option>
            <option value="月薪">月薪（月薪制）</option>
          </select>
        </div>
        {form.position === "月薪" && (
          <div style={{ fontSize: 10, color: COLORS.brass, padding: "2px 0 4px" }}>月薪職務為月薪制：工作時數固定 1、時薪＝月薪。</div>
        )}
        <SalaryNumRow label={form.position === "月薪" ? "工作時數（月薪制固定 1）" : "工作時數"} hint="自動計算" value={liveRecord.workHours} readOnly />
        <SalaryNumRow label={form.position === "月薪" ? "月薪" : "時薪單價"} hint="固定" value={form.hourlyRate} onChange={setF("hourlyRate")} />
        <SalaryNumRow label="加班時數" hint="自動計算" value={liveRecord.otHours} readOnly />
        <SalaryNumRow label="加班時薪" hint="固定" value={form.otRate} onChange={setF("otRate")} />
        <SalaryNumRow label="洗車獎金" hint={cwBonus != null ? `洗車表 ${cwBonus}` : ""} value={form.carWash} onChange={setF("carWash")} />
        <SalaryNumRow label="職務加級" hint="固定" value={form.dutyAllowance} onChange={setF("dutyAllowance")} />
        <SalaryNumRow label="特別獎金" hint="固定" value={form.specialBonus} onChange={setF("specialBonus")} />
        <SalaryTotalRow label="應發金額" value={c.gross} />
        <div style={{ borderTop: `1px dashed ${COLORS.border}` }} />
        <SalaryNumRow label="勞保" hint="固定" value={form.laborIns} onChange={setF("laborIns")} />
        <SalaryNumRow label="健保" hint="固定" value={form.healthIns} onChange={setF("healthIns")} />
        <SalaryNumRow label="借支" value={form.advance} onChange={setF("advance")} />
        <SalaryTotalRow label="實發金額" value={c.netRounded} strong />
        <div style={{ textAlign: "right", fontSize: 10, color: COLORS.textFaint, marginTop: -4 }}>
          （未進位 {c.net.toLocaleString()}；實發為無條件進位到百元）
        </div>
      </fieldset>

      <div style={{ fontSize: 12, color: COLORS.textMuted, fontWeight: 600, marginBottom: 6 }}>全員薪資總表（{year} 年 {month} 月）{readingCw ? "　讀取洗車紀錄中…" : ""}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {!picking && (
          <button onClick={() => setPicking(true)} disabled={saving || readingCw} style={{ flex: 1, minWidth: 150, padding: "11px 0", borderRadius: 8, border: "none", background: COLORS.cardBlue, color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
            🖨 列印總表（A4）
          </button>
        )}
        <button onClick={exportSalaryCsv} disabled={saving || readingCw} style={{ flex: 1, minWidth: 150, padding: "11px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
          ⤓ 匯出總表 CSV
        </button>
      </div>
      {picking && (
        <div style={{ marginTop: 10, background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: "10px 12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontSize: 12, color: COLORS.textMuted }}>選要印的人（{printPeople.length}／{employees.length}）</span>
            <button type="button" onClick={() => setPrintIds(printPeople.length === employees.length ? [] : null)} style={chipStyle(false)}>
              {printPeople.length === employees.length ? "全不選" : "全選"}
            </button>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
            {employees.map((e) => (
              <button key={e.id} type="button" onClick={() => togglePrint(e.id)} style={chipStyle(printPeople.includes(e))}>{e.name}</button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={() => printSalarySummary(printPeople)} disabled={!printPeople.length || saving || readingCw} style={{ flex: 2, padding: "11px 0", borderRadius: 8, border: "none", background: printPeople.length ? COLORS.cardBlue : COLORS.border, color: "#fff", fontSize: 13, fontWeight: 700, cursor: printPeople.length ? "pointer" : "default" }}>
              {`🖨 列印所選（${printPeople.length} 人）`}
            </button>
            <button type="button" onClick={() => setPicking(false)} style={{ flex: 1, padding: "11px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}>
              收起
            </button>
          </div>
        </div>
      )}
      <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: 8, lineHeight: 1.6 }}>
        標「固定」的欄位（時薪、加班時薪、勞保、健保、職務、職務加級、特別獎金）存一次後每個月自動帶入；工作／加班時數隨該月考勤自動更新，補登後不必重新儲存（月薪制固定 1、加班 0）。考勤卡合計含加班倍率；薪資將工作與加班分列計算。金額修改後請先儲存，再列印或匯出總表。「列印總表」先選要印的人，A4 直式，也可存成 PDF；洗車只帶入洗車獎金，台數明細到「報表」印「洗車統計」。
      </div>
    </div>
  );
}

// ===== 洗車紀錄表（管理員「報表」分頁）=====
// 實際填寫在 Google 試算表的分頁「洗車 YYYY-MM」（版面比照原本 Excel）；網站只負責開啟分頁、讀回數字，
// 依「當月數量合計 × 每單位金額（預設 8）」算出每人洗車獎金並帶入薪資。只有管理員能開啟／讀取。
const CARWASH_PRICES = [80, 100, 180, 250];
const CARWASH_SHIFTS = ["早", "晚"];
const carwashKey = (ym) => `carwash-${ym}`;
const carwashCache = new Map();
const carwashSubs = new Set();
const emptyCarwash = () => ({ rate: 8, units: {}, sales: {}, unknown: [] });
const cwNum = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };

async function loadCarwash(ym, force = false) {
  if (!force && carwashCache.has(ym)) return carwashCache.get(ym);
  let raw = null;
  try {
    raw = await window.storage.getCarwash(ym);
  } catch (e) {
    // 後端還沒更新（不認得 getCarwash）時，退回讀舊版網站內填寫的資料
    if (e && e.code === "UNSUPPORTED_ACTION") {
      const res = await window.storage.get(carwashKey(ym), true);
      raw = res && res.value ? JSON.parse(res.value) : null;
    } else throw e;
  }
  const data = raw ? { ...emptyCarwash(), ...raw } : null;
  carwashCache.set(ym, data);
  carwashSubs.forEach((f) => f());
  return data;
}

function useCarwash(ym) {
  const [, bump] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const f = () => bump((n) => n + 1);
    carwashSubs.add(f);
    setError("");
    loadCarwash(ym, true).catch((e) => setError((e && e.message) || "讀取失敗")); // 每次打開都重讀：洗車表在試算表直接填
    return () => { carwashSubs.delete(f); };
  }, [ym]);
  return { data: carwashCache.get(ym) || null, loaded: carwashCache.has(ym), error };
}

// 某員工當月洗車數量合計
function carwashUnitsOf(data, empId) {
  const u = data && data.units && data.units[empId];
  if (!u) return 0;
  return Object.values(u).reduce((s, v) => s + cwNum(v), 0);
}

// 某員工當月洗車獎金；完全沒有紀錄時回傳 null（薪資維持原本的洗車獎金）
function carwashBonusOf(data, empId) {
  const u = data && data.units && data.units[empId];
  if (!u || !Object.values(u).some((v) => cwNum(v) !== 0)) return null;
  return Math.round(carwashUnitsOf(data, empId) * cwNum(data.rate ?? 8));
}

function carwashSalesAmount(daySales) {
  let total = 0;
  CARWASH_SHIFTS.forEach((sh) => CARWASH_PRICES.forEach((p) => { total += p * cwNum(daySales && daySales[sh] && daySales[sh][p]); }));
  return total;
}

// A4 直式列印文件（薪資總表、洗車統計共用）：body 裡每頁是 <div class="page"><div class="fit">…</div></div>
function printDocHtml(title, body) {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${title}</title>
<style>
@page { size: A4 portrait; margin: 6mm; }
* { box-sizing: border-box; }
body { font-family: "Microsoft JhengHei","PingFang TC","Heiti TC",sans-serif; color:#111; margin:0; padding:0; font-weight:bold; }
.page { width: 198mm; margin: 0 auto; }
.fit { transform-origin: top center; }
h1 { font-size:17px; text-align:center; margin:1px 0 8px; font-weight:bold; }
.grid { display:grid; grid-template-columns: repeat(5, 1fr); column-gap:12px; row-gap:14px; }
table.card { border-collapse:collapse; width:100%; font-size:14px; font-weight:bold; page-break-inside:avoid; }
table.card th, table.card td { border:1px solid #333; padding:3px 3px; line-height:1.4; text-align:center; }
table.card th { background:#eee; font-weight:bold; white-space:nowrap; width:50%; }
table.card td { font-variant-numeric:tabular-nums; font-weight:bold; }
table.card tr.hl th, table.card tr.hl td { font-weight:bold; background:#f3f3f3; }
table.sum { border-collapse:collapse; margin:16px auto 0; font-size:16px; font-weight:bold; }
table.sum th, table.sum td { border:1px solid #333; padding:4px 16px; text-align:center; font-variant-numeric:tabular-nums; }
table.sum th { background:#eee; }
.page + .page { page-break-before: always; }
table.cw { border-collapse:collapse; width:100%; table-layout:fixed; font-size:15px; }
table.cw th, table.cw td { border:1px solid #333; height:26px; padding:1px 2px; text-align:center; font-variant-numeric:tabular-nums; }
table.cw .big { font-size:29px; }
table.cw .name { font-size:16px; }
table.cw .shade { background:#e6e6e6; }
table.cw tr.tot td:first-child { border:none; }
.noprint { text-align:center; margin-top:12px; }
@media print { .noprint { display:none; } }
</style></head>
<body>
${body}
<div class="noprint"><button onclick="window.print()" style="padding:8px 22px;font-size:14px;cursor:pointer;">列印 / 存成 PDF</button></div>
<script>
// 自動縮放：量測每一頁內容高度，若超過單頁可列印範圍就用 zoom 等比例縮小（zoom 會一併縮小版面高度，
// 分頁才會跟著縮），確保每一頁都印在同一張，不受印表機邊界大小影響。
function fitPages(){
  var TARGET = 940; // px（約 A4 可列印高度，已預留較大的印表機邊界）
  var list = document.querySelectorAll('.fit');
  for (var i=0;i<list.length;i++){
    var el=list[i], h=el.offsetHeight;
    if (h>TARGET) el.style.zoom = (TARGET/h);
  }
}
window.onload=function(){setTimeout(function(){fitPages();},500);};
</script>
</body></html>`;
}

// 洗車統計（報表分頁「列印用表格」印），版面照店裡的「洗車統計」Excel（A4 直式三頁）：
// 第 1 頁每人每日數量、單日合計（數量×單價），最後是每人數量合計與獎金；第 2、3 頁是 1～15 日、16 日～月底的早晚班各價位台數與金額。
function carwashPrintPages(cw, employees, year, month, esc) {
  if (!cw) return "";
  const days = new Date(year, month, 0).getDate();
  const rate = cwNum(cw.rate ?? 8);
  const units = cw.units || {}, sales = cw.sales || {};
  const n2 = (v) => Math.round(v * 100) / 100;
  const shown = (v) => (cwNum(v) ? n2(cwNum(v)) : ""); // 沒填的格子留白，和試算表一樣
  const dateCells = (d, attr = "") => `<td${attr}>${month}月${d}日</td><td${attr}>星期${WEEKDAY_SHORT[new Date(year, month - 1, d).getDay()]}</td>`;
  // 欄位是前 8 位員工（薪資順序，和範本建立洗車分頁時放的姓名相同）；第 9 位以後的人表上有數字也接在後面，不漏印
  const emps = employees.slice(0, 8);
  Object.keys(units).forEach((id) => { const e = employees.find((x) => x.id === id); if (e && !emps.includes(e)) emps.push(e); });
  const dayOf = (e, d) => (units[e.id] || {})[d];
  const unitRows = [];
  for (let d = 1; d <= days; d++) {
    const dayUnits = emps.reduce((s, e) => s + cwNum(dayOf(e, d)), 0);
    unitRows.push(`<tr>${dateCells(d)}${emps.map((e) => `<td>${shown(dayOf(e, d))}</td>`).join("")}<td class="shade">${n2(dayUnits * rate)}</td></tr>`);
  }
  const bonus = emps.map((e) => carwashBonusOf(cw, e.id) ?? 0);
  const unitsPage = `<div class="page"><div class="fit"><table class="cw">
<colgroup><col style="width:12%"><col style="width:11%">${emps.map(() => "<col>").join("")}<col style="width:11%"></colgroup>
<tr><th colspan="2" class="big">${month}月</th>${emps.map((e) => `<th class="name">${esc(e.name)}</th>`).join("")}<th class="shade">單日合計</th></tr>
${unitRows.join("\n")}
<tr><th colspan="2">數量合計</th>${emps.map((e) => `<td class="name">${n2(carwashUnitsOf(cw, e.id))}</td>`).join("")}<td></td></tr>
<tr><th colspan="2">洗車獎金</th>${bonus.map((b) => `<td class="shade">${b}</td>`).join("")}<td>${bonus.reduce((s, b) => s + b, 0)}</td></tr>
</table></div></div>`;
  const salesPage = (from, to, foot) => {
    const rows = [];
    for (let d = from; d <= to; d++) {
      CARWASH_SHIFTS.forEach((sh, i) => {
        const cnt = (sales[d] && sales[d][sh]) || {};
        const amount = CARWASH_PRICES.reduce((s, p) => s + p * cwNum(cnt[p]), 0);
        rows.push(`<tr>${i ? "" : dateCells(d, ' rowspan="2"')}<td${i ? ' class="shade"' : ""}>${sh}</td>${CARWASH_PRICES.map((p) => `<td>${shown(cnt[p])}</td>`).join("")}<td>${amount}</td></tr>`);
      });
    }
    return `<div class="page"><div class="fit"><table class="cw">
<colgroup><col style="width:12%"><col style="width:11%"><col style="width:8%">${CARWASH_PRICES.map(() => "<col>").join("")}<col></colgroup>
<tr class="big"><th colspan="3">${month}月</th>${CARWASH_PRICES.map((p) => `<th>${p}</th>`).join("")}<th>金額</th></tr>
${rows.join("\n")}${foot}
</table></div></div>`;
  };
  const salesTotal = Object.values(sales).reduce((s, d) => s + carwashSalesAmount(d), 0);
  return unitsPage + salesPage(1, 15, "") +
    salesPage(16, days, `\n<tr class="tot"><td colspan="${CARWASH_PRICES.length + 2}"></td><th>總計</th><td>${salesTotal}</td></tr>`);
}

function CarwashPanel({ employees }) {
  const today = new Date();
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  const ym = `${year}-${pad2(month)}`;
  const { data, loaded, error } = useCarwash(ym);
  const [opening, setOpening] = useState(false);
  const [link, setLink] = useState("");
  const [msg, setMsg] = useState("");

  const openSheet = async () => {
    setMsg(""); setLink(""); setOpening(true);
    // 先在點擊當下開一個空白分頁（避免手機擋彈出視窗），拿到網址後再導過去
    let win = null;
    try { win = window.open("", "_blank"); } catch (e) { win = null; }
    try {
      const url = await window.storage.openCarwashSheet(ym);
      if (win && !win.closed) win.location.href = url;
      else setLink(url);
      setLink(url);
    } catch (e) {
      if (win && !win.closed) win.close();
      setMsg(e && e.code === "UNSUPPORTED_ACTION"
        ? "後端程式尚未更新，請到 Apps Script 貼上最新版 Code.gs 並重新部署。"
        : `開啟失敗：${(e && e.message) || "請稍後再試"}`);
    } finally { setOpening(false); }
  };
  const [printing, setPrinting] = useState("");
  const [printLink, setPrintLink] = useState("");
  const [printMsg, setPrintMsg] = useState("");
  // 列印用表格：後端回傳 A4 PDF 網址。先在點擊當下開空白分頁（避免手機擋彈出視窗）
  const printForm = async (which) => {
    setPrintMsg(""); setPrintLink(""); setPrinting(which);
    let win = null;
    try { win = window.open("", "_blank"); } catch (e) { win = null; }
    try {
      const url = await window.storage.printSheetUrl(which, ym);
      if (win && !win.closed) win.location.href = url;
      setPrintLink(url);
    } catch (e) {
      if (win && !win.closed) win.close();
      setPrintMsg(e && e.code === "UNSUPPORTED_ACTION" ? "後端程式尚未更新" : `開啟失敗：${(e && e.message) || "請稍後再試"}`);
    } finally { setPrinting(""); }
  };
  // 洗車統計三頁：印之前重讀試算表，拿到剛填的數字。
  // 該月還沒有洗車分頁就先照範本建立（同「開啟洗車試算表填寫」），印出前 8 位員工的空白表
  const printCarwash = async () => {
    setPrintMsg(""); setPrintLink(""); setPrinting("carwash");
    try {
      let cw = await loadCarwash(ym, true);
      if (!cw) { await window.storage.openCarwashSheet(ym); cw = await loadCarwash(ym, true); }
      if (!cw) { setPrintMsg(`讀不到「洗車 ${ym}」分頁，請再按一次。`); return; }
      const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      showReportOverlay(printDocHtml(`${year}年${month}月洗車統計`, carwashPrintPages(cw, employees, year, month, esc)));
    } catch (e) {
      setPrintMsg(e && e.code === "UNSUPPORTED_ACTION" ? "後端程式尚未更新" : `洗車統計準備失敗：${(e && e.message) || "請稍後再試"}`);
    } finally { setPrinting(""); }
  };
  const refresh = () => { setMsg(""); loadCarwash(ym, true).then(() => setMsg("已讀取最新內容")).catch((e) => setMsg(`讀取失敗：${(e && e.message) || ""}`)); };

  const box = { background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 12, marginBottom: 12 };
  const sel = { flex: 1, padding: "8px 10px", borderRadius: 8, background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13 };
  const rate = cwNum((data && data.rate) ?? 8);
  const salesTotal = data ? Object.values(data.sales || {}).reduce((s, d) => s + carwashSalesAmount(d), 0) : 0;

  return (
    <div>
      <div style={box}>
        <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.text, marginBottom: 8 }}>洗車紀錄表</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <select value={month} onChange={(e) => { setMonth(Number(e.target.value)); setLink(""); setMsg(""); }} style={sel}>
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m} 月</option>)}
          </select>
          <select value={year} onChange={(e) => { setYear(Number(e.target.value)); setLink(""); setMsg(""); }} style={sel}>
            {[today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1].map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <button onClick={openSheet} disabled={opening} style={{ width: "100%", padding: "12px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#20160b", fontSize: 15, fontWeight: 700, cursor: "pointer", marginBottom: 8 }}>
          {opening ? "開啟中…" : `📝 開啟 ${month} 月洗車試算表填寫`}
        </button>
        {link && (
          <a href={link} target="_blank" rel="noreferrer" style={{ display: "block", textAlign: "center", fontSize: 13, color: COLORS.brass, marginBottom: 8 }}>
            如果沒有自動跳轉，點這裡開啟試算表
          </a>
        )}
        <button onClick={refresh} style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
          🔄 填完後按這裡重新讀取
        </button>
        {msg && <div style={{ fontSize: 12, marginTop: 8, color: msg.startsWith("已") ? COLORS.brass : COLORS.red, lineHeight: 1.5 }}>{msg}</div>}
        <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: 8, lineHeight: 1.6 }}>
          第一次開某個月份時，會在試算表自動建立「洗車 {ym}」分頁（版面同原本 Excel）。C1 是每單位洗車獎金（預設 8），
          每天在自己姓名欄填洗車數量；右邊填早／晚班 80、100、180、250 各價位台數。
          讀取後，每人洗車獎金會自動帶入當月「薪資」的洗車獎金欄。
        </div>
      </div>

      <div style={box}>
        <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.text, marginBottom: 8 }}>列印用表格</div>
        <div style={{ display: "flex", gap: 8 }}>
          {[["handwritten12", "🖨 手抄版 1+2島"], ["handwritten3", "🖨 手抄版 3島"], ["attendance", `🖨 ${month} 月出勤表`]].map(([w, label]) => (
            <button key={w} onClick={() => printForm(w)} disabled={!!printing} style={{ flex: 1, padding: "12px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
              {printing === w ? "準備中…" : label}
            </button>
          ))}
        </div>
        <button onClick={printCarwash} disabled={!!printing} style={{ width: "100%", marginTop: 8, padding: "12px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
          {printing === "carwash" ? "準備中…" : `🖨 ${month} 月洗車統計`}
        </button>
        {printLink && (
          <a href={printLink} target="_blank" rel="noreferrer" style={{ display: "block", textAlign: "center", fontSize: 13, color: COLORS.brass, marginTop: 8 }}>
            如果沒有自動開啟，點這裡打開 PDF
          </a>
        )}
        {printMsg && <div style={{ fontSize: 12, marginTop: 8, color: COLORS.red, lineHeight: 1.5 }}>{printMsg}</div>}
        <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: 8, lineHeight: 1.6 }}>
          打開的是 A4 PDF，一張表一頁（試算表裡的「手抄版」「出勤表」分頁），可直接列印或存檔；出勤表的月份照上面選的年月。需要用能開這份試算表的 Google 帳號登入。
          「洗車統計」是網站排好的 A4 三頁（每人每日台數、早晚班各價位台數），月份照上面選的年月；該月還沒有洗車分頁時會先照範本建立，印出前 8 位員工的空白表。
        </div>
      </div>

      <div style={box}>
        <div style={{ fontSize: 13, fontWeight: 700, color: COLORS.text, marginBottom: 6 }}>{month} 月彙總（從試算表讀取）</div>
        {error && <div style={{ fontSize: 12, color: COLORS.red }}>讀取失敗：{error}</div>}
        {!error && !loaded && <div style={{ fontSize: 12, color: COLORS.textMuted }}>讀取中…</div>}
        {!error && loaded && !data && <div style={{ fontSize: 12, color: COLORS.textMuted }}>這個月還沒有洗車試算表，按上面的按鈕開啟後就會建立。</div>}
        {data && (
          <>
            {employees.map((e) => (
              <div key={e.id} style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", borderBottom: `1px solid ${COLORS.border}`, fontSize: 13 }}>
                <span style={{ color: COLORS.text }}>{e.name}</span>
                <span style={{ color: COLORS.textMuted }}>{Math.round(carwashUnitsOf(data, e.id) * 100) / 100} × {rate} ＝ <b style={{ color: COLORS.brass }}>{carwashBonusOf(data, e.id) ?? 0}</b></span>
              </div>
            ))}
            <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 0 0", fontSize: 13 }}>
              <span style={{ color: COLORS.text }}>洗車收入合計</span>
              <b style={{ color: COLORS.brass }}>{salesTotal}</b>
            </div>
            {(data.unknown || []).length > 0 && (
              <div style={{ fontSize: 11, color: COLORS.red, marginTop: 8 }}>
                試算表裡這些姓名對不到系統員工，不會計入薪資：{data.unknown.join("、")}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function AdminView({ employees, punches, holidays, canEdit, lockedEmployeeId, onAddEmployee, onRemoveEmployee, onUpdateDay, onToggleHoliday, onExportBackup, onImportBackup, onReviewEmployee, onMoveEmployee, onSetEmployeeArchived, companyLocation, onSaveLocation, onClearLocation, otMultiplier, onSaveOtMultiplier, salary, onSaveSalary, declaration, onSaveDeclaration, salaryVisible, onSaveSalaryVisible, onRepublishSalary, busy }) {
  const multiplier = otMultiplier ?? 2;
  const today = new Date();
  const overrides = holidays || {};
  // 只有「已審核（active）」的員工才進入考勤名冊；待審核（pending）另外列在審核區。
  // 沒有 status 欄位的舊資料一律視為 active，維持相容。
  const activeEmployees = employees.filter(isCurrentEmployee);
  const archivedEmployees = employees.filter(e => e.status === "archived");
  const pendingEmployees = employees.filter((e) => e.status === "pending");
  const [employeeId, setEmployeeId] = useState(lockedEmployeeId || activeEmployees[0]?.id || "");
  const [adminTab, setAdminTab] = useState("records"); // 管理員畫面子分頁：records / staff / settings
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  const [editingDay, setEditingDay] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showAddEmp, setShowAddEmp] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");

  useEffect(() => {
    // 鎖定模式（員工只能看自己）時不需自動切換；其餘情況下目前選到的員工
    // 若不在 active 名冊中（例如剛被移除），自動選回第一位
    if (lockedEmployeeId) return;
    if (!activeEmployees.some((e) => e.id === employeeId)) {
      setEmployeeId(activeEmployees[0]?.id || "");
    }
  }, [employees, employeeId, lockedEmployeeId]);

  // 一般員工端只能看自己的卡：強制鎖定到本人；管理員則用下拉選單選人
  const selectedId = lockedEmployeeId || employeeId;
  const emp = activeEmployees.find((e) => e.id === selectedId);
  const total = daysInMonth(year, month);

  const rows = useMemo(
    () => computeMonthRows(emp, punches, year, month, multiplier, overrides),
    [emp, punches, year, month, multiplier, holidays]
  );

  const monthSubtotal = rows.reduce((s, r) => s + r.displayMin, 0);
  const monthRaw = rows.reduce((s, r) => s + r.subtotalMin, 0);
  // 「本月小計」只算正常時數：假日照舊 ×2；平日只算每天最多 8 小時的部分（扣掉超時），
  // 超時時數不算進小計，改成單獨列在最後一行。
  const monthBaseMin = rows.reduce((s, r) => s + (r.isHoliday ? r.subtotalMin * 2 : r.subtotalMin - r.otMin), 0);
  // 底部單獨列出平日超時（超過 8 小時）的總時數，不乘倍率
  const monthOtMin = rows.reduce((s, r) => s + r.otMin, 0);

  // 匯出目前這位員工的當月考勤成 CSV（工時以「小時」為單位，半小時顯示為 0.5，可用 Excel 開啟做薪資計算）
  const exportEmployeeCsv = () => {
    if (!emp) return;
    const header = ["日期", "星期", "上午上班", "上午下班", "下午上班", "下午下班", "原始工時(小時)", "假日", "計算後工時(小時)"];
    const body = rows.map((r) => {
      const [y, m, d] = r.dateKey.split("-").map(Number);
      const w = "週" + WEEKDAY_SHORT[new Date(y, m - 1, d).getDay()];
      return [
        `${month}/${r.day}`, w,
        fmtCell(r.am.inTs), fmtCell(r.am.outTs), fmtCell(r.pm.inTs), fmtCell(r.pm.outTs),
        r.subtotalMin ? minToHours(r.subtotalMin) : "",
        r.isHoliday ? "是" : "",
        r.displayMin ? minToHours(r.displayMin) : "",
      ];
    });
    const totalRow = ["本月小計", "", "", "", "", "", minToHours(monthRaw), "", minToHours(monthSubtotal)];
    downloadCsv(
      `考勤_${emp.name}_${year}-${pad2(month)}.csv`,
      [[`${emp.name}　${year}年${month}月　考勤卡（單位：小時）`], [], header, ...body, [], totalRow]
    );
  };

  // 匯出全體員工的當月工時彙總成 CSV（工時以「小時」為單位，一次看完所有人，方便薪資結算）
  const exportAllSummaryCsv = () => {
    const header = ["姓名", "原始工時(小時)", "加乘(小時)", "本月合計(小時)"];
    const body = activeEmployees.map((e) => {
      const rws = computeMonthRows(e, punches, year, month, multiplier, overrides);
      const sub = rws.reduce((s, r) => s + r.displayMin, 0);
      const raw = rws.reduce((s, r) => s + r.subtotalMin, 0);
      return [e.name, minToHours(raw), minToHours(sub - raw), minToHours(sub)];
    });
    downloadCsv(
      `月度彙總_${year}-${pad2(month)}.csv`,
      [[`${year}年${month}月　全員工時彙總（單位：小時）`], [], header, ...body]
    );
  };

  const submitAddEmployee = async () => {
    if (!newName.trim() || !newPhone.trim()) return;
    await onAddEmployee(newName, newPhone);
    setNewName("");
    setNewPhone("");
    setShowAddEmp(false);
  };

  // 管理員畫面分成三個子分頁（考勤卡／員工管理／設定），避免所有面板全部堆在一起
  const adminTabBar = canEdit && (
    <div style={{ display: "flex", background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 4, marginBottom: 14 }}>
      {[["records", "考勤卡"], ["staff", "員工管理"], ["salary", "薪資"], ["settings", "設定"], ["reports", "報表"]].map(([key, label]) => (
        <button
          key={key}
          onClick={() => setAdminTab(key)}
          style={{
            flex: 1, padding: "9px 0", borderRadius: 7, border: "none", cursor: "pointer",
            fontSize: 13, fontWeight: 600, fontFamily: "'IBM Plex Sans', sans-serif",
            background: adminTab === key ? COLORS.brassSoft : "transparent",
            color: adminTab === key ? COLORS.brass : COLORS.textMuted,
          }}
        >
          {label}
          {key === "staff" && pendingEmployees.length > 0 && (
            <span style={{ marginLeft: 5, background: COLORS.red, color: "#fff", fontSize: 10, fontWeight: 700, borderRadius: 9, padding: "1px 6px" }}>
              {pendingEmployees.length}
            </span>
          )}
        </button>
      ))}
    </div>
  );

  const staffSection = (
    <>
      <PendingApprovalPanel pending={pendingEmployees} onReview={onReviewEmployee} busy={busy} />
      <AddEmployeeForm
        showAddEmp={showAddEmp} setShowAddEmp={setShowAddEmp}
        newName={newName} setNewName={setNewName}
        newPhone={newPhone} setNewPhone={setNewPhone}
        submitAddEmployee={submitAddEmployee} busy={busy}
      />
      <AccountListPanel employees={activeEmployees} onMove={onMoveEmployee} onArchive={id => onSetEmployeeArchived(id, true)} busy={busy} />
      <ArchivedEmployeesPanel employees={archivedEmployees} onRestore={id => onSetEmployeeArchived(id, false)} busy={busy} />
    </>
  );

  const settingsSection = (
    <>
      <SalaryVisibilityPanel visible={!!salaryVisible} onToggle={onSaveSalaryVisible} onRepublish={onRepublishSalary} />
      <DeclarationPanel employees={activeEmployees} salary={salary} punches={punches} multiplier={multiplier} overrides={overrides} declaration={declaration} onSaveDeclaration={onSaveDeclaration} />
      <LocationPanel companyLocation={companyLocation} onSave={onSaveLocation} onClear={onClearLocation} busy={busy} />
      <OvertimeRatePanel multiplier={multiplier} onSave={onSaveOtMultiplier} busy={busy} />
      <BackupPanel onExport={onExportBackup} onImport={onImportBackup} busy={busy} />
    </>
  );

  return (
    <div>
      {adminTabBar}

      {canEdit && adminTab === "staff" && staffSection}
      {canEdit && adminTab === "salary" && (
        <SalaryPanel
          employees={activeEmployees}
          punches={punches}
          holidays={holidays}
          otMultiplier={multiplier}
          salary={salary}
          onSaveSalary={onSaveSalary}
        />
      )}
      {canEdit && adminTab === "settings" && settingsSection}
      {canEdit && adminTab === "reports" && <CarwashPanel employees={activeEmployees} />}

      {(!canEdit || adminTab === "records") && (
        !activeEmployees.length ? (
          <div style={{ textAlign: "center", padding: "50px 0", color: COLORS.textMuted, fontSize: 13 }}>
            {canEdit ? "尚無員工帳號（可到「員工管理」分頁新增或審核申請）" : "尚無員工帳號"}
          </div>
        ) : (
        <>
      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
        {/* 鎖定模式（員工只能看自己）不顯示員工下拉選單，避免看到別人的卡 */}
        {!lockedEmployeeId && (
          <select
            value={employeeId}
            onChange={(e) => { setEmployeeId(e.target.value); setEditingDay(null); setConfirmRemove(false); }}
            style={{
              flex: 1.4, padding: "9px 10px", borderRadius: 8,
              background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
              color: COLORS.text, fontSize: 13, outline: "none",
            }}
          >
            {activeEmployees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        )}
        <select
          value={month}
          onChange={(e) => setMonth(Number(e.target.value))}
          style={{
            flex: 1, padding: "9px 10px", borderRadius: 8,
            background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
            color: COLORS.text, fontSize: 13, outline: "none",
          }}
        >
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
            <option key={m} value={m}>{m} 月</option>
          ))}
        </select>
        <select
          value={year}
          onChange={(e) => setYear(Number(e.target.value))}
          style={{
            flex: 1, padding: "9px 10px", borderRadius: 8,
            background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
            color: COLORS.text, fontSize: 13, outline: "none",
          }}
        >
          {[today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1].map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
      </div>

      {canEdit && emp && (
        !confirmRemove ? (
          <button
            onClick={() => setConfirmRemove(true)}
            style={{ background: "none", border: "none", color: COLORS.textFaint, fontSize: 12, cursor: "pointer", padding: 0, marginBottom: 14 }}
          >
            移除員工「{emp.name}」
          </button>
        ) : (
          <div style={{
            display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
            background: COLORS.redSoft, border: `1px solid #A9584B`, borderRadius: 8,
            padding: "8px 10px", marginBottom: 14,
          }}>
            <span style={{ fontSize: 12, color: COLORS.red }}>確定要移除「{emp.name}」嗎？此動作無法復原</span>
            <button
              onClick={() => { onRemoveEmployee(emp.id); setConfirmRemove(false); }}
              disabled={busy}
              style={{ padding: "5px 12px", borderRadius: 6, border: "none", background: COLORS.red, color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer" }}
            >
              確定移除
            </button>
            <button
              onClick={() => setConfirmRemove(false)}
              style={{ padding: "5px 12px", borderRadius: 6, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 12, cursor: "pointer" }}
            >
              取消
            </button>
          </div>
        )
      )}

      {/* CSV 匯出僅限管理員；員工端（管理紀錄頁）不提供下載功能 */}
      {canEdit && (
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <button
            onClick={exportEmployeeCsv}
            disabled={!emp}
            style={{
              flex: 1, minWidth: 150, padding: "9px 0", borderRadius: 8,
              border: `1px solid ${COLORS.brassDim}`, background: "none",
              color: COLORS.brass, fontSize: 13, fontWeight: 600,
              cursor: emp ? "pointer" : "default", opacity: emp ? 1 : 0.5,
            }}
          >
            ⤓ 匯出本月考勤 CSV
          </button>
          <button
            onClick={exportAllSummaryCsv}
            style={{
              flex: 1, minWidth: 150, padding: "9px 0", borderRadius: 8,
              border: `1px solid ${COLORS.brassDim}`, background: "none",
              color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer",
            }}
          >
            ⤓ 匯出全員月度彙總 CSV
          </button>
        </div>
      )}

      <div style={{
        background: COLORS.cardPaper,
        borderRadius: 8,
        border: `1px solid ${COLORS.cardBlue}`,
        overflow: "hidden",
        color: "#1E2A33",
      }}>
        <div style={{ background: COLORS.cardBlue, padding: "8px 12px", textAlign: "center", color: "#fff", fontSize: 15, fontWeight: 600, letterSpacing: 4 }}>
          考勤卡
        </div>
        <div style={{ padding: "10px 12px 4px", borderBottom: `1px solid ${COLORS.cardLine}` }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 6 }}>
            <span>姓名：<b>{emp?.name || "—"}</b></span>
            <span style={{ color: COLORS.cardBlue }}>{year} 年 {month} 月份</span>
          </div>
          {canEdit && (
            <div style={{ fontSize: 11, color: COLORS.cardBlue, opacity: 0.75 }}>系統會自動偵測國定假日；點選任一天也可手動修改上班／下班時間或覆寫假日設定。時間下方紅色「實 ○○:○○」為員工實際按下打卡的當下時間，可與登記時間比對。</div>
          )}
          <div style={{ display: "flex", gap: 14, marginTop: 6, fontSize: 10 }}>
            <span style={{ display: "flex", alignItems: "center", gap: 4, color: COLORS.cardRedText }}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: COLORS.cardRedBg, border: `1px solid ${COLORS.cardRedText}`, display: "inline-block" }} />
              國定假日（全天 ×2）
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 4, color: COLORS.cardAmberText }}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: COLORS.cardAmberBg, border: `1px solid ${COLORS.cardAmberText}`, display: "inline-block" }} />
              超時（超過 8 小時 ×{multiplier}）
            </span>
          </div>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11, minWidth: 340 }}>
            <thead>
              <tr style={{ color: COLORS.cardBlue }}>
                <th rowSpan={2} style={thStyle(38)}>日期</th>
                <th colSpan={2} style={thStyle()}>上　午</th>
                <th colSpan={2} style={thStyle()}>下　午</th>
                <th rowSpan={2} style={thStyle(44)}>小計</th>
              </tr>
              <tr style={{ color: COLORS.cardBlue }}>
                <th style={thStyle()}>上班</th>
                <th style={thStyle()}>下班</th>
                <th style={thStyle()}>上班</th>
                <th style={thStyle()}>下班</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <React.Fragment key={r.day}>
                  <tr
                    onClick={() => canEdit && setEditingDay(editingDay === r.day ? null : r.day)}
                    style={{ cursor: canEdit ? "pointer" : "default", background: editingDay === r.day ? COLORS.cardBlueSoft : "transparent" }}
                  >
                    <td style={{ ...tdStyle(true), color: r.isHoliday ? COLORS.cardRedText : tdStyle(true).color, fontWeight: r.isHoliday ? 700 : 400 }}>
                      {r.day}{r.isHoliday ? " 假" : ""}
                    </td>
                    <td style={tdStyle()}><PunchTimeCell selTs={r.am.inTs} actualTs={r.am.inActual} showActual={canEdit} /></td>
                    <td style={tdStyle()}><PunchTimeCell selTs={r.am.outTs} actualTs={r.am.outActual} showActual={canEdit} /></td>
                    <td style={tdStyle()}><PunchTimeCell selTs={r.pm.inTs} actualTs={r.pm.inActual} showActual={canEdit} /></td>
                    <td style={tdStyle()}><PunchTimeCell selTs={r.pm.outTs} actualTs={r.pm.outActual} showActual={canEdit} /></td>
                    <td style={{
                      ...tdStyle(),
                      background: r.isHoliday ? COLORS.cardRedBg : (r.otMin > 0 ? COLORS.cardAmberBg : undefined),
                      color: r.isHoliday ? COLORS.cardRedText : (r.otMin > 0 ? COLORS.cardAmberText : tdStyle().color),
                      fontWeight: r.isHoliday || r.otMin > 0 ? 700 : 400,
                    }}>
                      {r.isHoliday ? (
                        r.subtotalMin > 0 && <div>{minToHours(r.subtotalMin)} ×2</div>
                      ) : r.otMin > 0 ? (
                        // 有超時：不寫合併後的時數，改成分兩行寫「基本 8 小時」與「+超時時數」
                        <>
                          <div>{minToHours(r.subtotalMin - r.otMin)}</div>
                          <div style={{ fontSize: 9, fontWeight: 400 }}>+{minToHours(r.otMin)}</div>
                        </>
                      ) : (
                        <div>{r.displayMin ? minToHours(r.displayMin) : ""}</div>
                      )}
                    </td>
                  </tr>
                  {canEdit && editingDay === r.day && (
                    <DayEditRow
                      row={r}
                      colCount={6}
                      busy={busy}
                      onClose={() => setEditingDay(null)}
                      onToggleHoliday={onToggleHoliday}
                      onSave={(times) => {
                        // 先關閉編輯列讓畫面即時更新，儲存在背景進行（updateDayPunch 已做樂觀更新）
                        setEditingDay(null);
                        onUpdateDay(emp.id, emp.name, r.dateKey, times);
                      }}
                    />
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{
          padding: "10px 12px", borderTop: `1px solid ${COLORS.cardBlue}`,
          background: COLORS.cardBlueSoft,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 12, color: COLORS.cardBlue }}>本月小計（不含超時，含假日×2）</span>
            <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 16, fontWeight: 700, color: COLORS.cardBlue }}>
              {minToHours(monthBaseMin)}
            </span>
          </div>
          {monthOtMin > 0 && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 3 }}>
              <span style={{ fontSize: 10, color: COLORS.cardAmberText, opacity: 0.9 }}>平日超時（超過 8 小時，另計）</span>
              <span style={{ fontFamily: "'Space Mono', monospace", fontSize: 12, fontWeight: 600, color: COLORS.cardAmberText }}>
                {minToHours(monthOtMin)}
              </span>
            </div>
          )}
        </div>
      </div>
        </>
        )
      )}
    </div>
  );
}

function LocationPanel({ companyLocation, onSave, onClear, busy }) {
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState(companyLocation?.address ?? "");
  const [lat, setLat] = useState(companyLocation?.lat ?? "");
  const [lng, setLng] = useState(companyLocation?.lng ?? "");
  const [radius, setRadius] = useState(companyLocation?.radius ?? 200);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState("");

  const inputStyle = {
    padding: "8px 10px", borderRadius: 8, background: COLORS.panelRaised,
    border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none",
  };

  const useCurrentPosition = () => {
    setError("");
    setLocating(true);
    if (!navigator.geolocation) {
      setLocating(false);
      setError("此裝置或瀏覽器不支援定位功能");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLat(pos.coords.latitude.toFixed(6));
        setLng(pos.coords.longitude.toFixed(6));
        setLocating(false);
      },
      (err) => {
        setLocating(false);
        setError("無法取得目前位置，請確認已允許定位權限");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const save = () => {
    const la = parseFloat(lat), ln = parseFloat(lng), r = parseInt(radius, 10);
    if (Number.isNaN(la) || Number.isNaN(ln) || Number.isNaN(r) || r <= 0) {
      setError("請輸入有效的緯度、經度與範圍");
      return;
    }
    onSave({ lat: la, lng: ln, radius: r, address: address.trim() });
    setEditing(false);
  };

  return (
    <div style={{
      background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10,
      padding: 12, marginBottom: 14,
    }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8 }}>打卡地點限制</div>

      {!editing ? (
        <div>
          {companyLocation ? (
            <div style={{ fontSize: 13, color: COLORS.text, marginBottom: 8 }}>
              已啟用：{companyLocation.address && <>{companyLocation.address}　</>}
              範圍 <b>{companyLocation.radius}</b> 公尺
              <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: 2 }}>
                座標 {companyLocation.lat.toFixed(5)}, {companyLocation.lng.toFixed(5)}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 13, color: COLORS.textFaint, marginBottom: 8 }}>
              目前未啟用，員工可在任何地點打卡
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => setEditing(true)}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}
            >
              {companyLocation ? "修改設定" : "設定範圍"}
            </button>
            {companyLocation && (
              <button
                onClick={onClear}
                disabled={busy}
                style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}
              >
                停用限制
              </button>
            )}
          </div>
        </div>
      ) : (
        <div>
          <div style={{ fontSize: 11, color: COLORS.textFaint, marginBottom: 8 }}>
            建議管理員站在公司現場，按「使用目前位置」自動抓取座標
          </div>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="公司地址（僅供標記顯示，例如：台北市中山區OO路100號）"
            style={{ ...inputStyle, width: "100%", marginBottom: 10 }}
          />
          <button
            onClick={useCurrentPosition}
            disabled={locating}
            style={{ width: "100%", padding: "9px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#1B1A17", fontWeight: 600, fontSize: 13, cursor: "pointer", marginBottom: 10 }}
          >
            {locating ? "定位中…" : "📍 使用目前位置"}
          </button>
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <input value={lat} onChange={(e) => setLat(e.target.value)} placeholder="緯度" style={{ ...inputStyle, flex: 1 }} />
            <input value={lng} onChange={(e) => setLng(e.target.value)} placeholder="經度" style={{ ...inputStyle, flex: 1 }} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
            <input value={radius} onChange={(e) => setRadius(e.target.value)} placeholder="公尺" style={{ ...inputStyle, width: 90 }} />
            <span style={{ fontSize: 12, color: COLORS.textFaint }}>公尺範圍（GPS 有誤差，室內建議至少 150 公尺）</span>
          </div>
          {error && <div style={{ fontSize: 12, color: COLORS.red, marginBottom: 8 }}>{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={save}
              disabled={busy}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#1B1A17", fontWeight: 600, fontSize: 13, cursor: "pointer" }}
            >
              儲存
            </button>
            <button
              onClick={() => setEditing(false)}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// 申報薪資表：以當月真實打卡為基礎、刪掉部分打卡天數使實發落在 30500~34000。
// 第一次按會「產生並固定」（存到後台），之後按只會顯示同一份；要重算請按「再次調整」。
// 完全不更動真實打卡/薪資資料（申報快照存在獨立的 declaration 資料）。
// 匯出「已固定」的申報薪資：指定人員×指定月份，只讀現有快照、不重新產生（不會覆蓋任何固定結果）。
// 版面比照紙本總表：欄位由上往下，每位員工每個月一欄，A4 橫印。
function printDeclarationSelection(declaration, people, year, months) {
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const cols = [];
  people.forEach((p) => months.forEach((m) => {
    const snap = (declaration || {})[`${year}-${pad2(m)}`];
    const r = snap && snap.emps ? snap.emps[p.id] : null;
    cols.push({ name: p.name, month: m, rec: r ? r.rec : null });
  }));
  const fields = [
    ["序號", (c, i) => i + 1],
    ["月份", (c) => `${c.month} 月`],
    ["職務", (c) => (c.rec ? (c.rec.position === "站長" ? "月薪" : (c.rec.position || "")) : "")],
    ["姓名", (c) => c.name],
    ["工作時數", (c) => c.rec && salNum(c.rec.workHours)],
    ["時薪單價", (c) => c.rec && salNum(c.rec.hourlyRate)],
    ["加班時數", (c) => c.rec && salNum(c.rec.otHours)],
    ["加班時薪", (c) => c.rec && salNum(c.rec.otRate)],
    ["洗車獎金", (c) => c.rec && salNum(c.rec.carWash)],
    ["職務加級", (c) => c.rec && salNum(c.rec.dutyAllowance)],
    ["特別獎金", (c) => c.rec && salNum(c.rec.specialBonus)],
    ["應發金額", (c) => c.rec && salaryCalc(c.rec).gross, "hl"],
    ["勞保", (c) => c.rec && salNum(c.rec.laborIns)],
    ["健保", (c) => c.rec && salNum(c.rec.healthIns)],
    ["借支", (c) => c.rec && salNum(c.rec.advance)],
    ["實發(未進位)", (c) => c.rec && salaryCalc(c.rec).net],
    ["簽章", () => "", "sign"],
    ["實發金額", (c) => (c.rec ? salaryCalc(c.rec).netRounded : "未產生"), "hl"],
  ];
  const body = fields.map(([label, get, cls]) => `<tr class="${cls || ""}"><th>${esc(label)}</th>${cols.map((c, i) => {
    const v = get(c, i);
    return `<td>${v === "" || v == null || v === false ? "&nbsp;" : esc(v === 0 ? "" : v)}</td>`;
  }).join("")}</tr>`).join("");
  const range = months.length ? `${months[0]}${months.length > 1 ? `～${months[months.length - 1]}` : ""} 月` : "";
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>${year}年${range}申報薪資</title>
<style>
@page { size: A4 landscape; margin: 8mm; }
* { box-sizing: border-box; }
body { font-family:"Microsoft JhengHei","PingFang TC","Heiti TC",sans-serif; color:#111; margin:0; font-weight:bold; }
.page { width: 279mm; margin: 0 auto; }
.fit { transform-origin: top center; }
h1 { font-size:18px; text-align:center; margin:2px 0 8px; }
table { border-collapse:collapse; width:100%; font-size:14px; }
th, td { border:1.5px solid #222; padding:5px 4px; text-align:center; }
th { background:#e6e6e6; white-space:nowrap; width:100px; }
tr.hl th, tr.hl td { background:#f3f3f3; }
tr.sign td, tr.sign th { height:56px; }
.foot { text-align:right; margin-top:6px; font-size:13px; }
</style></head><body>
<div class="page"><div class="fit">
<h1>${year} 年 ${range}　申報薪資</h1>
<table>${body}</table>
<div class="foot">日期：民國 ${year - 1911} 年 ${range}</div>
</div></div>
<script>
function fitPages(){var T=680,l=document.querySelectorAll('.fit');for(var i=0;i<l.length;i++){var h=l[i].offsetHeight,w=l[i].scrollWidth,pw=l[i].parentNode.clientWidth;var s=Math.min(1,T/h,pw/w);if(s<1)l[i].style.zoom=s;}}
window.onload=function(){setTimeout(fitPages,300);};
</script></body></html>`;
  showReportOverlay(html);
}

// 匯出指定人員、指定月份的已固定申報薪資（只讀，不重新產生）
function DeclarationExport({ employees, declaration, defaultYear }) {
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(defaultYear);
  const [months, setMonths] = useState([]);
  const [ids, setIds] = useState([]);
  const toggle = (list, setList, v) => setList(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const fixed = (m) => !!((declaration || {})[`${year}-${pad2(m)}`] || {}).emps;
  const ready = months.length && ids.length;
  const run = () => {
    const people = employees.filter((e) => ids.includes(e.id));
    const ms = [...months].sort((a, b) => a - b);
    printDeclarationSelection(declaration, people, year, ms);
  };
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} style={{ width: "100%", marginTop: 8, padding: "10px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}>
        📄 匯出指定人員／月份（不重新產生）
      </button>
    );
  }
  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px dashed ${COLORS.border}` }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 6 }}>匯出已固定的申報薪資（只讀取，不會重新產生或覆蓋）</div>
      <select value={year} onChange={(e) => setYear(Number(e.target.value))} style={{ padding: "6px 8px", borderRadius: 7, background: COLORS.panelRaised, color: COLORS.text, border: `1px solid ${COLORS.border}`, marginBottom: 8 }}>
        {[defaultYear - 1, defaultYear, defaultYear + 1].map((y) => <option key={y} value={y}>{y}</option>)}
      </select>
      <div style={{ fontSize: 11, color: COLORS.textFaint, margin: "2px 0 4px" }}>月份（✓＝已固定）</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
        {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
          <button key={m} type="button" onClick={() => toggle(months, setMonths, m)} style={chipStyle(months.includes(m))}>{m}月{fixed(m) ? "✓" : ""}</button>
        ))}
      </div>
      <div style={{ fontSize: 11, color: COLORS.textFaint, margin: "2px 0 4px" }}>人員</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
        {employees.map((e) => (
          <button key={e.id} type="button" onClick={() => toggle(ids, setIds, e.id)} style={chipStyle(ids.includes(e.id))}>{e.name}</button>
        ))}
      </div>
      <button disabled={!ready} onClick={run} style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: "none", background: ready ? COLORS.brass : COLORS.border, color: "#20160b", fontSize: 14, fontWeight: 700, cursor: ready ? "pointer" : "default" }}>
        🖨 匯出所選（可存成 PDF）
      </button>
      <div style={{ fontSize: 11, color: COLORS.textFaint, marginTop: 6, lineHeight: 1.5 }}>
        未固定的月份會顯示「未產生」。存 PDF：按列印後在 iPhone 列印預覽用兩指放大，再點分享 →「儲存到檔案」。
      </div>
    </div>
  );
}

function DeclarationPanel({ employees, salary, punches, multiplier, overrides, declaration, onSaveDeclaration }) {
  const today = new Date();
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth() + 1);
  const ym = `${year}-${pad2(month)}`;
  const existing = (declaration || {})[ym];
  const selStyle = {
    flex: 1, padding: "8px 10px", borderRadius: 8, background: COLORS.panelRaised,
    border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none",
  };

  const generateFixed = () => {
    // 已固定：直接顯示同一份，不重算
    if (existing && existing.emps) { printDeclarationSnapshot(visibleDeclarationSnapshot(existing, employees), year, month); return; }
    const snap = buildDeclarationSnapshot(employees, salary, punches, year, month, multiplier, overrides);
    onSaveDeclaration(ym, snap);
    printDeclarationSnapshot(snap, year, month);
  };
  const readjust = () => {
    const snap = buildDeclarationSnapshot(employees, salary, punches, year, month, multiplier, overrides);
    onSaveDeclaration(ym, snap); // 覆蓋固定
    printDeclarationSnapshot(snap, year, month);
  };

  return (
    <div style={{ background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 12, marginBottom: 14 }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8 }}>
        申報薪資表
        <span style={{ fontSize: 10, color: COLORS.textFaint, marginLeft: 8 }}>
          網站版本 {typeof __BUILD_TIME__ !== "undefined" ? __BUILD_TIME__ : "開發版"}
        </span>
      </div>
      <div style={{ fontSize: 11, color: COLORS.textFaint, lineHeight: 1.6, marginBottom: 10 }}>
        以<b>當月真實打卡</b>為基礎，<b>刪掉部分已打卡的天數</b>使<b>實發薪資落在 30500~34000</b>（刪天時優先打散最長連續、盡量避免連上 7 天）；
        月薪職務<b>固定月休 8 天、連續上班不超過 6 天</b>、申報用職務加級 <b>5000</b>、無特別獎金。第一次按會<b>產生並固定</b>（存到後台），之後再按只會顯示<b>同一份</b>；
        要重新調整請按「<b>再次調整</b>」。<b>不會更動任何真實打卡與薪資資料</b>（申報資料獨立儲存）。
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <select value={month} onChange={(e) => setMonth(Number(e.target.value))} style={selStyle}>
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => <option key={m} value={m}>{m} 月</option>)}
        </select>
        <select value={year} onChange={(e) => setYear(Number(e.target.value))} style={selStyle}>
          {[today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1].map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      <div style={{ fontSize: 11, color: existing ? COLORS.brass : COLORS.textFaint, marginBottom: 8 }}>
        {existing
          ? `本月申報表已固定（產生於 ${new Date(existing.generatedAt).toLocaleString("zh-TW")}）`
          : "本月尚未產生；第一次按「產生並固定」會建立並鎖定這份申報表。"}
      </div>
      <button
        onClick={generateFixed}
        style={{ width: "100%", padding: "11px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#20160b", fontSize: 14, fontWeight: 700, cursor: "pointer", marginBottom: 8 }}
      >
        {existing ? "🖨 檢視／列印申報薪資表" : "🖨 產生並固定申報薪資表"}
      </button>
      <button
        onClick={readjust}
        style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}
      >
        🔄 再次調整當月申報表格
      </button>

      <DeclarationExport employees={employees} declaration={declaration} defaultYear={year} />
    </div>
  );
}

function OvertimeRatePanel({ multiplier, onSave, busy }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(multiplier));
  const [error, setError] = useState("");

  const inputStyle = {
    padding: "8px 10px", borderRadius: 8, background: COLORS.panelRaised,
    border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none",
  };

  const save = () => {
    const v = parseFloat(value);
    if (Number.isNaN(v) || v <= 0) {
      setError("請輸入大於 0 的數字");
      return;
    }
    onSave(v);
    setEditing(false);
    setError("");
  };

  return (
    <div style={{
      background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10,
      padding: 12, marginBottom: 14,
    }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8 }}>平日超時（超過 8 小時）倍率</div>

      {!editing ? (
        <div>
          <div style={{ fontSize: 13, color: COLORS.text, marginBottom: 8 }}>
            目前設定：超過 8 小時的部分以 <b>×{multiplier}</b> 計算工時
          </div>
          <button
            onClick={() => { setValue(String(multiplier)); setEditing(true); setError(""); }}
            style={{ width: "100%", padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}
          >
            修改倍率
          </button>
        </div>
      ) : (
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
            <input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="例如 2"
              style={{ ...inputStyle, width: 100 }}
            />
            <span style={{ fontSize: 12, color: COLORS.textFaint }}>倍（例如 1.34、1.67、2）</span>
          </div>
          {error && <div style={{ fontSize: 12, color: COLORS.red, marginBottom: 8 }}>{error}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={save}
              disabled={busy}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#1B1A17", fontWeight: 600, fontSize: 13, cursor: "pointer" }}
            >
              儲存
            </button>
            <button
              onClick={() => { setEditing(false); setError(""); }}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function BackupPanel({ onExport, onImport, busy }) {
  const fileInputRef = useRef(null);
  const [confirming, setConfirming] = useState(false);

  const handleFileChange = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    if (!confirming) return;
    setConfirming(false);
    onImport(file);
  };

  return (
    <div style={{
      background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10,
      padding: 12, marginBottom: 14,
    }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8 }}>資料備份</div>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          onClick={onExport}
          disabled={busy}
          style={{
            flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`,
            background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer",
          }}
        >
          匯出備份
        </button>
        {!confirming ? (
          <button
            onClick={() => setConfirming(true)}
            disabled={busy}
            style={{
              flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`,
              background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer",
            }}
          >
            從備份還原
          </button>
        ) : (
          <button
            onClick={() => fileInputRef.current && fileInputRef.current.click()}
            disabled={busy}
            style={{
              flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.red}`,
              background: COLORS.redSoft, color: COLORS.red, fontSize: 13, fontWeight: 600, cursor: "pointer",
            }}
          >
            選擇檔案（將覆蓋目前所有資料）
          </button>
        )}
        <input ref={fileInputRef} type="file" accept="application/json" onChange={handleFileChange} style={{ display: "none" }} />
      </div>
      {confirming && (
        <button
          onClick={() => setConfirming(false)}
          style={{ marginTop: 6, background: "none", border: "none", color: COLORS.textFaint, fontSize: 11, cursor: "pointer", padding: 0 }}
        >
          取消還原
        </button>
      )}
    </div>
  );
}

// 管理員審核區：列出待審核的新申請帳號，可逐一「通過」或「拒絕」
function PendingApprovalPanel({ pending, onReview, busy }) {
  if (!pending || pending.length === 0) return null;
  return (
    <div style={{
      background: COLORS.panel, border: `1px solid ${COLORS.brassDim}`, borderRadius: 10,
      padding: 12, marginBottom: 14,
    }}>
      <div style={{ fontSize: 12, color: COLORS.brass, marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
        <span>待審核申請</span>
        <span style={{
          background: COLORS.brassSoft, color: COLORS.brass, borderRadius: 10,
          padding: "1px 8px", fontSize: 11, fontWeight: 700,
        }}>{pending.length}</span>
      </div>
      <div style={{ fontSize: 11, color: COLORS.textFaint, marginBottom: 10 }}>
        通過後才會加入打卡名冊並可開始打卡；拒絕則會移除該申請。
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {pending.map((e) => (
          <div key={e.id} style={{
            display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
            background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
            borderRadius: 8, padding: "8px 10px",
          }}>
            <div style={{ flex: 1, minWidth: 120 }}>
              <div style={{ fontSize: 14, color: COLORS.text, fontWeight: 600 }}>{e.name}</div>
              <div style={{ fontSize: 11, color: COLORS.textFaint }}>手機：{e.phone}</div>
            </div>
            <button
              onClick={() => onReview(e.id, "approve")}
              disabled={busy}
              style={{
                padding: "7px 14px", borderRadius: 8, border: "none",
                background: COLORS.green, color: "#fff", fontSize: 13, fontWeight: 600,
                cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1,
              }}
            >
              通過
            </button>
            <button
              onClick={() => onReview(e.id, "reject")}
              disabled={busy}
              style={{
                padding: "7px 12px", borderRadius: 8, border: `1px solid ${COLORS.border}`,
                background: "none", color: COLORS.textMuted, fontSize: 13,
                cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1,
              }}
            >
              拒絕
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

// 管理員專用：查看員工帳號（姓名）與密碼（手機號碼），供員工忘記密碼時查詢。
// 密碼屬敏感資訊，預設以圓點遮蔽，點眼睛才顯示。
function AccountListPanel({ employees, onMove, onArchive, busy }) {
  const [show, setShow] = useState(false);
  const [confirmId, setConfirmId] = useState("");
  if (!employees.length) return null;
  return (
    <div style={{
      background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10,
      padding: 12, marginBottom: 14,
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <div style={{ fontSize: 12, color: COLORS.textMuted }}>員工帳號密碼</div>
        <button
          type="button"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? "隱藏密碼" : "顯示密碼"}
          style={{
            display: "flex", alignItems: "center", gap: 5,
            background: "none", border: "none", cursor: "pointer",
            color: show ? COLORS.brass : COLORS.textMuted, fontSize: 12, padding: 4,
          }}
        >
          <EyeIcon off={show} />
          {show ? "隱藏" : "顯示"}
        </button>
      </div>
      <div style={{ fontSize: 11, color: COLORS.textFaint, marginBottom: 8 }}>
        密碼即為登入用的手機號碼；員工忘記時可在此查詢。用右側 ↑ ↓ 可調整順序（會同步套用到下拉選單、薪資、匯出與列印）。
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {employees.map((e, i) => (
          <div key={e.id} style={{
            display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6,
            background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`,
            borderRadius: 8, padding: "8px 10px",
          }}>
            <span style={{ fontSize: 14, color: COLORS.text, fontWeight: 600, marginRight: 10, wordBreak: "break-all", flex: 1 }}>{e.name}</span>
            <span style={{
              fontFamily: "'Space Mono', monospace", fontSize: 14,
              color: show ? COLORS.brass : COLORS.textFaint,
              letterSpacing: show ? 0.5 : 2, whiteSpace: "nowrap", marginRight: 10,
            }}>
              {show ? (e.phone || "—") : "••••••••"}
            </span>
            {onMove && (
              <span style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={() => onMove(e.id, -1)}
                  disabled={busy || i === 0}
                  aria-label="上移"
                  title="上移"
                  style={{
                    width: 28, height: 28, borderRadius: 6, cursor: i === 0 ? "default" : "pointer",
                    background: COLORS.panel, border: `1px solid ${COLORS.border}`,
                    color: i === 0 ? COLORS.textFaint : COLORS.brass,
                    opacity: i === 0 ? 0.4 : 1, fontSize: 14, lineHeight: 1, padding: 0,
                  }}
                >
                  ↑
                </button>
                <button
                  type="button"
                  onClick={() => onMove(e.id, 1)}
                  disabled={busy || i === employees.length - 1}
                  aria-label="下移"
                  title="下移"
                  style={{
                    width: 28, height: 28, borderRadius: 6, cursor: i === employees.length - 1 ? "default" : "pointer",
                    background: COLORS.panel, border: `1px solid ${COLORS.border}`,
                    color: i === employees.length - 1 ? COLORS.textFaint : COLORS.brass,
                    opacity: i === employees.length - 1 ? 0.4 : 1, fontSize: 14, lineHeight: 1, padding: 0,
                  }}
                >
                  ↓
                </button>
              </span>
            )}
            {onArchive && <button type="button" disabled={busy} aria-label={`封存 ${e.name}`}
              onClick={() => setConfirmId(e.id)} style={{ minHeight: 36, padding: "6px 9px", borderRadius: 6,
                border: `1px solid ${COLORS.border}`, background: COLORS.panel, color: COLORS.textMuted, fontSize: 12, cursor: "pointer" }}>封存</button>}
            {confirmId === e.id && <div role="group" aria-label={`封存確認 ${e.name}`} style={{ width: "100%", fontSize: 12, lineHeight: 1.8, color: COLORS.textMuted, paddingTop: 6 }}>
              <div>封存「{e.name}」後將停用帳號，並從考勤、薪資、名單及報表隱藏。歷史資料保留，可在封存管理還原。</div>
              <button type="button" disabled={busy} onClick={async () => { if (await onArchive(e.id)) setConfirmId(""); }}
                style={{ minHeight: 44, marginTop: 8, padding: "8px 14px", border: "none", borderRadius: 6, background: COLORS.brass, color: COLORS.bg }}>確認封存</button>
              <button type="button" disabled={busy} onClick={() => setConfirmId("")}
                style={{ minHeight: 44, marginLeft: 8, padding: "8px 14px", borderRadius: 6, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted }}>取消</button>
            </div>}
          </div>
        ))}
      </div>
    </div>
  );
}

function ArchivedEmployeesPanel({ employees, onRestore, busy }) {
  const [open, setOpen] = useState(false);
  const [confirmId, setConfirmId] = useState("");
  return <div style={{ marginBottom: 14, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 12 }}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
      style={{ width: "100%", minHeight: 44, textAlign: "left", border: "none", background: "none", color: COLORS.textMuted, fontSize: 13 }}>
      {open ? "▾" : "▸"} 封存管理（{employees.length}）
    </button>
    {open && <div style={{ fontSize: 12, color: COLORS.textMuted, lineHeight: 1.8 }}>
      {!employees.length ? "目前沒有封存員工" : employees.map(e => <div key={e.id} style={{ padding: "10px 0", borderTop: `1px solid ${COLORS.border}` }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
          <span>{e.name}</span>
          <button type="button" disabled={busy} aria-label={`還原 ${e.name}`} onClick={() => setConfirmId(e.id)}
            style={{ minHeight: 44, border: `1px solid ${COLORS.border}`, borderRadius: 6, background: "none", color: COLORS.brass, padding: "8px 12px" }}>還原</button>
        </div>
        {confirmId === e.id && <div>
          還原後帳號可重新登入，原有考勤與薪資會回到一般頁面。
          <div><button type="button" disabled={busy} onClick={async () => { if (await onRestore(e.id)) setConfirmId(""); }}
            style={{ minHeight: 44, background: COLORS.brass, border: "none", borderRadius: 6, padding: "8px 12px", marginTop: 8 }}>確認還原</button>
          <button type="button" disabled={busy} onClick={() => setConfirmId("")}
            style={{ minHeight: 44, border: "none", background: "none", color: COLORS.textMuted, marginLeft: 8 }}>取消</button></div>
        </div>}
      </div>)}
    </div>}
  </div>;
}

// 管理員設定：是否開放員工查看「上個月」薪資（預設關閉）。後端也會檢查這個開關，不只是前端隱藏分頁。
function SalaryVisibilityPanel({ visible, onToggle, onRepublish }) {
  return (
    <div style={{ background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 12, marginBottom: 14 }}>
      <div style={{ fontSize: 12, color: COLORS.textMuted, marginBottom: 8 }}>開放員工查看薪資</div>
      <div style={{ fontSize: 11, color: COLORS.textFaint, lineHeight: 1.6, marginBottom: 10 }}>
        開啟後，員工在打卡頁會多一個「薪資」分頁，只能看到<b>自己</b>上個月的薪資明細。預設關閉。
        開放後若你又修改了薪資或考勤，按「更新員工可見的薪資」同步（儲存薪資時也會自動同步）。
      </div>
      <button
        onClick={() => onToggle(!visible)}
        style={{ width: "100%", padding: "10px 0", borderRadius: 8, border: visible ? "none" : `1px solid ${COLORS.brassDim}`, background: visible ? COLORS.brass : "none", color: visible ? "#20160b" : COLORS.brass, fontSize: 14, fontWeight: 700, cursor: "pointer", marginBottom: visible ? 8 : 0 }}
      >
        {visible ? "✅ 已開放（點此關閉）" : "目前關閉（點此開放）"}
      </button>
      {visible && (
        <button
          onClick={onRepublish}
          style={{ width: "100%", padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.brassDim}`, background: "none", color: COLORS.brass, fontSize: 13, fontWeight: 600, cursor: "pointer" }}
        >
          更新員工可見的薪資
        </button>
      )}
    </div>
  );
}

// 員工端「薪資」分頁：向後端以「姓名＋手機號碼」驗證身分後，只取得自己上個月的薪資。
function EmployeeSalaryTab({ name, pw }) {
  const [state, setState] = useState({ loading: true, error: "", ym: "", rec: null });
  useEffect(() => {
    let alive = true;
    (async () => {
      if (!pw) { setState({ loading: false, error: "請先登出再重新登入一次，才能查看薪資。", ym: "", rec: null }); return; }
      try {
        const res = await window.storage.getMySalary(name, pw);
        if (alive) setState({ loading: false, error: "", ym: res.ym || "", rec: res.record || null });
      } catch (e) {
        const msg = e.message === "disabled" ? "管理員目前未開放查看薪資。"
          : e.message === "unauthorized" ? "身分驗證失敗，請登出後重新登入。"
          : "讀取失敗，請稍後再試。";
        if (alive) setState({ loading: false, error: msg, ym: "", rec: null });
      }
    })();
    return () => { alive = false; };
  }, [name, pw]);

  const box = { background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: "12px 14px" };
  if (state.loading) return <div style={{ ...box, textAlign: "center", color: COLORS.textMuted, fontSize: 13 }}>讀取中…</div>;
  if (state.error) return <div style={{ ...box, textAlign: "center", color: COLORS.red, fontSize: 13 }}>{state.error}</div>;
  if (!state.rec) return <div style={{ ...box, textAlign: "center", color: COLORS.textMuted, fontSize: 13 }}>上個月（{state.ym}）的薪資尚未公布。</div>;

  const r = state.rec;
  const n = (x) => { const v = Number(x); return isFinite(v) ? v : 0; };
  const monthly = r.position === "月薪" || r.position === "站長";
  const rows = [
    ["工作時數", n(r.workHours)], [monthly ? "月薪" : "時薪單價", n(r.hourlyRate)],
    ["加班時數", n(r.otHours)], ["加班時薪", n(r.otRate)],
    ["洗車獎金", n(r.carWash)], ["職務加級", n(r.dutyAllowance)], ["特別獎金", n(r.specialBonus)],
    ["應發金額", n(r.gross), true], ["勞保", n(r.laborIns)], ["健保", n(r.healthIns)], ["借支", n(r.advance)],
    ["實發金額", n(r.netRounded), true],
  ];
  return (
    <div style={box}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
        <span style={{ fontSize: 15, fontWeight: 700, color: COLORS.text }}>{name} 薪資單</span>
        <span style={{ fontSize: 12, color: COLORS.textFaint }}>{state.ym.replace("-", " 年 ")} 月</span>
      </div>
      {rows.map(([k, v, strong]) => (
        <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: `1px solid ${COLORS.border}` }}>
          <span style={{ fontSize: 13, color: strong ? COLORS.text : COLORS.textMuted, fontWeight: strong ? 700 : 400 }}>{k}</span>
          <span style={{ fontSize: 14, fontFamily: "'Space Mono', monospace", color: strong ? COLORS.brass : COLORS.text, fontWeight: strong ? 700 : 400 }}>{v.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

function AddEmployeeForm({ showAddEmp, setShowAddEmp, newName, setNewName, newPhone, setNewPhone, submitAddEmployee, busy }) {
  return (
    <div style={{ marginBottom: 14 }}>
      {!showAddEmp ? (
        <button
          onClick={() => setShowAddEmp(true)}
          style={{ background: "none", border: "none", color: COLORS.brass, fontSize: 13, cursor: "pointer", padding: "4px 0" }}
        >
          ＋ 新增員工
        </button>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, background: COLORS.panel, border: `1px solid ${COLORS.border}`, borderRadius: 10, padding: 12 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="姓名（帳號）"
              style={{ flex: 1, padding: "9px 10px", borderRadius: 8, background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none" }}
            />
            <input
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
              placeholder="手機號碼（密碼）"
              style={{ flex: 1, padding: "9px 10px", borderRadius: 8, background: COLORS.panelRaised, border: `1px solid ${COLORS.border}`, color: COLORS.text, fontSize: 13, outline: "none" }}
            />
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={submitAddEmployee}
              disabled={busy}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: "none", background: COLORS.brass, color: "#1B1A17", fontWeight: 600, fontSize: 13, cursor: "pointer" }}
            >
              新增
            </button>
            <button
              onClick={() => setShowAddEmp(false)}
              style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1px solid ${COLORS.border}`, background: "none", color: COLORS.textMuted, fontSize: 13, cursor: "pointer" }}
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function thStyle(width) {
  return {
    border: `1px solid ${COLORS.cardLine}`,
    padding: "5px 2px",
    fontWeight: 500,
    background: COLORS.cardBlueSoft,
    width: width || undefined,
  };
}
function tdStyle(isDay) {
  return {
    border: `1px solid ${COLORS.cardLine}`,
    padding: "4px 2px",
    textAlign: "center",
    fontFamily: isDay ? "'IBM Plex Sans', sans-serif" : "'Space Mono', monospace",
    color: isDay ? "#3A4A56" : "#1E2A33",
  };
}

// 共用計算與流程測試入口。
export { SalaryPanel, salaryEffectiveRecord, salaryHoursOf, salaryCalc, computeMonthRows, buildMonthlySchedule, buildDeclarationSnapshot, printDeclarationSelection, carwashBonusOf, CarwashPanel };
