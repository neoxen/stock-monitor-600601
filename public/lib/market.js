// A股交易时段与行情状态判断（统一使用北京时间 Asia/Shanghai）

const TZ = 'Asia/Shanghai';

export function shanghaiParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    minutes: hour * 60 + minute,
    secondsOfDay: hour * 3600 + minute * 60 + second,
    weekday: weekdayMap[parts.weekday] ?? 0,
  };
}

// 解析 "YYYY-MM-DD HH:MM:SS" 或 "YYYYMMDDHHMMSS" 为上海本地时间秒数
export function parseDataTime(str) {
  if (!str) return null;
  let m = String(str).trim().match(/^(\d{4})-?(\d{2})-?(\d{2})[ T]?(\d{2}):?(\d{2}):?(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return {
    date: `${y}-${mo}-${d}`,
    time: `${h}:${mi}:${s}`,
    secondsOfDay: Number(h) * 3600 + Number(mi) * 60 + Number(s),
  };
}

// 两个上海本地秒数（同一天内）之差，单位秒
function ageSeconds(nowParts, dataParsed) {
  return nowParts.secondsOfDay - dataParsed.secondsOfDay;
}

const SESSION_MORNING = [9 * 60 + 30, 11 * 60 + 30];
const SESSION_AFTERNOON = [13 * 60, 15 * 60];

export function inTradingSession(minutes) {
  return (
    (minutes >= SESSION_MORNING[0] && minutes <= SESSION_MORNING[1]) ||
    (minutes >= SESSION_AFTERNOON[0] && minutes <= SESSION_AFTERNOON[1])
  );
}

/**
 * 结合当前时间和行情自带的时间戳判断市场状态。
 * 行情时间戳不是今天 => 休市（周末/节假日/盘前数据未更新），不会把旧数据当实时。
 */
export function getMarketStatus({ quoteDate, quoteTime, now = new Date(), maxAgeSec = 180 }) {
  const nowP = shanghaiParts(now);
  const isWeekday = nowP.weekday >= 1 && nowP.weekday <= 5;
  const dataParsed = parseDataTime(`${quoteDate} ${quoteTime}`);

  if (!dataParsed) {
    return {
      code: 'stale',
      label: '行情时间未知',
      tradable: false,
      detail: '无法识别行情时间戳，不生成信号',
    };
  }

  if (quoteDate !== nowP.date) {
    return {
      code: 'closed',
      label: '休市',
      tradable: false,
      detail: `当前展示的是最近交易日 ${quoteDate} 的收盘数据（北京时间 ${nowP.date} ${nowP.time.slice(0, 5)}）`,
    };
  }

  if (!isWeekday) {
    return {
      code: 'closed',
      label: '休市',
      tradable: false,
      detail: `周末休市，展示 ${quoteDate} 行情`,
    };
  }

  const m = nowP.minutes;
  if (m < SESSION_MORNING[0]) {
    const auction = m >= 9 * 60 + 15;
    return {
      code: 'preopen',
      label: auction ? '集合竞价' : '未开盘',
      tradable: false,
      detail: auction
        ? '9:30 开盘前为集合竞价时段，不生成信号'
        : '尚未开盘，9:30 开始交易后才会生成信号',
    };
  }

  if (m > SESSION_MORNING[1] && m < SESSION_AFTERNOON[0]) {
    return {
      code: 'lunch',
      label: '午间休市',
      tradable: false,
      detail: '11:30–13:00 午间休市，不生成新信号',
    };
  }

  if (inTradingSession(m)) {
    const age = ageSeconds(nowP, dataParsed);
    if (age > maxAgeSec || age < -120) {
      return {
        code: 'stale',
        label: '行情未更新',
        tradable: false,
        detail: `行情时间 ${quoteTime} 与实际时间 ${nowP.time} 相差 ${age} 秒，数据可能滞后，暂不生成信号`,
      };
    }
    return {
      code: 'trading',
      label: '交易中',
      tradable: true,
      detail: '盘中实时行情',
    };
  }

  return {
    code: 'closed',
    label: '已收盘',
    tradable: false,
    detail: `今日已收盘，展示 ${quoteDate} 收盘数据`,
  };
}
