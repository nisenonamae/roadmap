/*
  タスクの計算のルール。アプリ(行軍表)とActionsの両方がこのファイルを使う。

  数字は保存しない。タスクの定義と毎日の記録を、最初の日から順にたどって
  累計・連続・最長連続・未実行連続・世代内累計・貯金・状況を毎回出し直す。
  同じ記録からは必ず同じ結果が出るので、持ち越しのずれや上書きが起きない。

  規則は Notion 時代の毎朝の生成(generate_daily_tasks v23)と同じ。
    - 新規は累計3で進行中へ。未実行2日連続で要再設定
    - 進行中は未実行3日連続で要再設定。14日連続で定着
    - 定着は60日連続で熟達。1日でも落とせば進行中へ
    - 熟達は落とせば定着へ
    - 実験と随時は上がりも落ちもしない
    - 「今日は該当しない」は無かった日として扱う。連続を保ち、累計は増やさない
    - 定着と熟達は記録が無ければ完了、随時は該当しない、貯金が1日分あれば完了
    - 要再設定から立て直した(新規に戻した)日は、累計・連続・世代内累計を0から数え直す(最長連続は残す)
  e10 から、実行を細かく数える(線は、自分で決めた1日の目標量だけ。ほかに「何%から」は置かない)
    - 実行率 = やった量 ÷ 1日の目標量(頭打ちなし)。量のないタスクは自分で入れた%。何も入れなければ、完了=100%・未完了=0%(今までどおり)
    - 累計・世代内累計には、実行率をそのまま足す
    - 連続は、実行率が100%以上の日だけ伸びる(届かなければ切れる)
    - 未実行の連続(要再設定への近づき)は、やりきれば0に戻り(今までどおり)、届かなければ足りない分(1 − 実行率)だけ増える
    - 経験 = 実行率の通算。立て直しても0に戻らない(立て直すときの材料)
  e13 から、実行間隔に「週に〇回」(週3・間1)。必須でない日は、付けなければ該当しない(連続は切れない)
*/
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TaskEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DONE = new Set(["完了", "超過完了", "不完全な完了"]);
  const EXCUSED = new Set(["今日は該当しない"]);
  const AUTO_DONE = new Set(["定着", "熟達"]);
  // 毎日の行が立つ状況。休止中・実験終了・殿堂入り・達成済み・アーカイブは立たない
  const GENERATED = new Set(["新規", "進行中", "要再設定", "実験", "定着", "熟達", "随時"]);
  const RULES = { PROMOTE_AT: 3, DROP_NEW_AT: 2, DROP_ACTIVE_AT: 3, TO_SETTLED: 14, TO_MASTERED: 60 };
  const WEEKDAYS = "月火水木金土日";

  function addDays(d, n) {
    const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) + n * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  }
  function daysBetween(a, b) {
    return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
  }
  function weekdayMon0(d) { return (new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7; }

  // 週に〇回(e13):「週3」「週3・間1」。月曜〜日曜の1週間に n 回、どの日でもいい。間1 は、やった次の日を休みにする
  function weeklySpec(spec) {
    const m = /^週\s*(\d+)\s*回?(?:\s*[・,、]?\s*間\s*(\d+))?/.exec(String(spec || "").trim());
    return m ? { n: Math.max(1, Math.min(7, +m[1])), gap: m[2] ? Math.max(0, Math.min(3, +m[2])) : 0 } : null;
  }
  // 今日を除いた残りの日で、あと何回まで入れられるか(間をあけるなら、その分だけ減る)
  function weekCap(daysLeft, gap) { return gap > 0 ? Math.ceil(daysLeft / (gap + 1)) : daysLeft; }

  // 実行間隔。空欄なら毎日、数字があれば最終達成日からその日数ごと、曜日があればその曜日だけ
  function isDue(spec, day, lastDone) {
    spec = (spec || "").trim();
    if (!spec) return true;
    if (weeklySpec(spec)) return true;                     // 週に〇回:出る日かどうかは replay で決める(その週にやった数で)
    if (spec === "1回") return true;                       // 1回だけ:済ませるまで毎日出る(済ませたら達成済みで行が立たない)
    // 日付を並べたもの(例:「日付:2026-10-09,2026-10-11」)なら、その日にだけ出る
    const dates = spec.match(/\d{4}-\d{2}-\d{2}/g);
    if (dates) return dates.includes(day);
    const m = spec.match(/(\d+)/);
    if (m) {
      const n = +m[1];
      if (n <= 1 || !lastDone) return true;
      return daysBetween(lastDone, day) >= n;
    }
    const days = Array.from(spec).filter(c => WEEKDAYS.includes(c));
    if (days.length) return days.includes(WEEKDAYS[weekdayMon0(day)]);
    return true;
  }

  // その日の実行率。量・%が入っていればそれで、なければ完了かどうかで(今までどおり)
  //   goal  1日の目標量(なければ貯金の1日の分量)
  function ratioOf(rec, check, goal, bankCovers) {
    if (EXCUSED.has(check)) return null;
    rec = rec || {};
    if (rec.ratio !== undefined && rec.ratio !== null && rec.ratio !== "") return Math.max(0, +rec.ratio / 100 || 0);
    const hasDid = rec.did !== undefined && rec.did !== null && rec.did !== "";
    if (goal > 0 && hasDid) { const r = Math.max(0, +rec.did / goal || 0); return (bankCovers || DONE.has(check)) ? Math.max(1, r) : r; }
    return DONE.has(check) ? 1 : 0;
  }
  const r9 = x => Math.round(x * 1e9) / 1e9;

  // その日の終わりに、明日の状況を決める(ratio を渡すと、実行率で判定する)
  function nextStatus(cur, check, total, miss, prevStreak, ratio) {
    if (cur === "実験" || cur === "随時") return cur;
    const excused = EXCUSED.has(check), done = ratio === undefined ? DONE.has(check) : (ratio !== null && ratio >= 1);
    const streak = prevStreak + (done ? 1 : 0);
    const missed = !done && !excused;
    if (cur === "熟達") return missed ? "定着" : "熟達";
    if (cur === "定着") return missed ? "進行中" : (streak >= RULES.TO_MASTERED ? "熟達" : "定着");
    if (cur === "新規") {
      if (total >= RULES.PROMOTE_AT) return "進行中";
      if (miss >= RULES.DROP_NEW_AT) return "要再設定";
      return "新規";
    }
    if (cur === "進行中") {
      if (!missed && streak >= RULES.TO_SETTLED) return "定着";
      if (miss >= RULES.DROP_ACTIVE_AT) return "要再設定";
      return "進行中";
    }
    return cur;
  }

  function sortBy(arr, key) {
    return (arr || []).slice().sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0));
  }
  function genAt(gens, day) {
    let g = { gen: 1, from: null };
    for (const x of gens) if (x.from <= day) g = x;
    return g;
  }

  // 手で入れた状況の変更を1つ効かせる。要再設定から新規に戻す(立て直す)ときは、累計・連続・世代内累計を0から数え直す
  const GROWTH = new Set(["新規", "進行中", "定着", "熟達", "要再設定"]);
  function applyEvent(st, e) {
    if ("ondemand" in e) { st.od = !!e.ondemand; st.legacyOd = false; }
    if (e.status === "随時") { st.od = true; st.legacyOd = true; if (!GROWTH.has(st.status)) st.status = "新規"; return; }   // 前の「随時」:印を付けて、育ちはそのまま(育ちの無い状況なら新規から)
    if (e.status && st.legacyOd && e.status === "進行中" && e.resume) { st.od = false; st.legacyOd = false; }        // 前の「通常に戻す」
    if (e.status) {
      if (e.status === "新規" && st.status === "要再設定") { st.total = 0; st.streak = 0; st.genTotal = 0; st.miss = 0; }
      st.status = e.status;
    }
  }

  /*
    def   タスクの定義
    logFor(day)  その日の記録を返す関数。無ければ undefined
    until  ここまでたどる(この日を含む)

    返すもの
      days  行が立った日ごとの、その日の朝の状態
      next  until の日の終わりの状態(=翌朝の状態)
  */
  function replay(def, logFor, until) {
    const ini = def.initial || {};
    const iniOd = !!def.ondemand || ini.status === "随時";
    let st = {
      od: iniOd, legacyOd: ini.status === "随時",
      status: ini.status === "随時" ? "新規" : (ini.status || "新規"),
      total: +ini.total || 0, streak: +ini.streak || 0, best: +ini.best || 0, miss: +ini.miss || 0,
      lastDone: ini.lastDone || null, bank: +ini.bank || 0, prevBooking: ini.prevBooking || "",
      genTotal: ini.genTotal != null ? +ini.genTotal : (+ini.total || 0),
      exp: ini.exp != null ? +ini.exp : (+ini.total || 0), tries: ini.tries != null ? +ini.tries : (+ini.total || 0),
    };
    const gens = sortBy(def.generations, "from");
    const events = sortBy(def.events, "date");
    let gen = genAt(gens, def.created).gen || 1;
    const quota = +def.quota || 0, goal = +def.goal || quota;
    const imported = def.importedUntil || null;
    const wk = weeklySpec(def.interval);
    const days = [];
    const start0 = logFor && logFor.first && def.created && logFor.first < def.created ? logFor.first : def.created;   // e14 作った日より前にさかのぼって付けた記録があれば、そこから
    if (!start0 || start0 > until) return { days, next: st, gen };

    let ei = 0;
    for (let day = start0; day <= until; day = addDays(day, 1)) {
      const todays = [];
      while (ei < events.length && events[ei].date <= day) {
        if (events[ei].date === day) todays.push(events[ei]);
        ei++;
      }
      // 休止中から再開する出来事は、行が立つ前に効かせる
      if (!GENERATED.has(st.status)) {
        const revive = todays.find(e => e.status && GENERATED.has(e.status));
        if (revive) st.status = revive.status;
      }

      let rec = logFor(day);
      // e14 作った日より前は、さかのぼって付けた日にだけ行を立てる(付けていない日は、やらなかった日にしない)
      if (def.created && day < def.created && !(rec && rec.check)) continue;
      // 取り込んだ最後の日に、ルールでは行が立つはずなのにNotionに行が無かったタスクは、
      // Notionでもうやめていたもの。切り替えのあとは行を立てず、アーカイブとして扱う
      // (実行間隔で休みの日だったものは、行が無くて当然なので当てはまらない)
      // STAGE・WAVEが「進行中」でない日は、そのタスクの行を立てない(切り替えた日から効く。過去は書き換えない)
      if (def.gate && day >= def.gate.start && !gateOpen(def.gate, day) && !rec) {
        // 待機中の日でも、手で入れた変更(状況の操作・数字の直し)は効かせる。やらなかった日としては数えない
        for (const e of todays) { applyEvent(st, e); if (e.set) Object.assign(st, e.set); }
        continue;
      }
      if (imported && day === imported && !rec && !def.noDrop && GENERATED.has(st.status) && isDue(def.interval, day, st.lastDone)) {
        st.status = "アーカイブ"; st.dropped = imported;
        continue;
      }
      // 週に〇回:その週にまだ足りていなくて、休みの日(やった次の日)でなければ行が立つ。
      // 残りの日がぎりぎりになった日だけ必須(付けなければ未実行。週の終わりに足りない数だけ ✕)。それ以外の日は、付けなければ該当しない
      let wkInfo = null;
      if (wk) {
        const wd = weekdayMon0(day), ws = addDays(day, -wd);
        if (st.wkStart !== ws) { st.wkStart = ws; st.wkDone = 0; }
        const need = wk.n - (st.wkDone || 0), rest = wk.gap > 0 && !!st.lastDone && daysBetween(st.lastDone, day) <= wk.gap;
        wkInfo = { n: wk.n, done: st.wkDone || 0, need: Math.max(0, need), req: need > 0 && !rest && need > weekCap(6 - wd, wk.gap) && weekCap(7 - wd, wk.gap) > weekCap(6 - wd, wk.gap), rest, gap: wk.gap };   // 今日をのがすと、入れられる回が1つ減る日だけ必須(足りない数だけ ✕ になる)
      }
      // 取り込んだ期間は、Notionに行があった日がそのまま行の立つ日
      const generated = (imported && day <= imported)
        ? !!rec
        : GENERATED.has(st.status) && (wkInfo ? wkInfo.need > 0 && !wkInfo.rest : isDue(def.interval, day, st.lastDone));
      if (!generated) {
        // 行が立たない日(休止中・実行間隔で休みの日など)に手で入れた変更(アーカイブ・休止など)も、その日に効かせる
        for (const e of todays) { applyEvent(st, e); if (e.set) Object.assign(st, e.set); }
        continue;
      }
      rec = rec || {};

      // 世代が上がった日から、世代内累計を数え直す
      const g = genAt(gens, day);
      if ((g.gen || 1) !== gen) {
        if ((g.gen || 1) > gen) st.genTotal = 0;
        gen = g.gen || 1;
      }

      // その日の行に手で入れた変更(状況・数字の直し)
      const firstGen = gens.length ? (gens[0].gen || 1) : 1;
      for (const e of todays) {
        applyEvent(st, e);
        if (e.set) {
          // 最初の世代のあいだは、世代内累計は累計と同じ。累計を直したら同じだけ動かす
          if ("total" in e.set && !("genTotal" in e.set) && gen === firstGen) {
            st.genTotal += (+e.set.total || 0) - st.total;
          }
          Object.assign(st, e.set);
        }
      }

      let check = rec.check, bankCovers = false;
      if (!check) {
        if (st.od || st.status === "随時") check = "今日は該当しない";   // 随時は、記録が無ければ出番なし(定着・熟達でも自動では完了にしない)
        else if (def.emptyNA && (rec.ratio === undefined || rec.ratio === null || rec.ratio === "")) check = "今日は該当しない";   // 回数が決まっていないきっかけ:付けなかった日は、きっかけが来なかった日
        else if (wkInfo && !wkInfo.req && (rec.ratio === undefined || rec.ratio === null || rec.ratio === "")) check = "今日は該当しない";   // 週に〇回:必須でない日は、やらなければ該当しない
        else if (AUTO_DONE.has(st.status)) check = "完了";
        else if (quota > 0 && st.bank >= quota) { check = "完了"; bankCovers = true; }
        else if (quota > 0 && st.bank > 0) check = "進行中";
        else check = "未着手";
      }
      // 量や%を入れたのに、完了かどうかを付けていない日は、実行率で決める
      const ratio = ratioOf(rec, check, goal, bankCovers);
      if (!rec.check && !bankCovers && ratio !== null && (rec.did != null && rec.did !== "" || rec.ratio != null && rec.ratio !== "")) check = ratio >= 1 ? "完了" : ratio > 0 ? "進行中" : check;

      days.push({
        date: day, status: st.status, od: !!st.od, check, gen, genTotal: st.genTotal,
        total: st.total, streak: st.streak, best: st.best, miss: st.miss, lastDone: st.lastDone,
        bank: quota > 0 ? st.bank : null, prevBooking: st.prevBooking, rec, ratio, goal: goal || null, exp: st.exp, tries: st.tries,
        wk: wkInfo,
      });

      // その日の終わり(実行率で数える。量を入れていない日は、今までどおり 1 か 0)
      const excused = ratio === null, rr = ratio || 0, done = !excused && rr >= 1;
      const total = r9(st.total + rr);
      const streak = done ? st.streak + 1 : (excused ? st.streak : 0);
      const best = Math.max(st.best, streak);
      const miss = excused ? st.miss : done ? 0 : r9(st.miss + 1 - rr);     // やりきれば0に戻る(今までどおり)。届かなければ、足りない分だけ増える
      const lastDone = done ? day : st.lastDone;
      // 1回だけのタスク(RAIDの「1回だけ」の作戦):1回済ませたら達成済み。済ませるまでは毎日出し、要再設定には落とさない
      const once = def.once || (def.interval || "").trim() === "1回";
      st = {
        od: st.od, legacyOd: st.legacyOd,
        status: once ? (done ? "達成済み" : st.status) : nextStatus(st.status, check, total, miss, st.streak, ratio),
        total, streak, best, miss: once ? 0 : miss, lastDone,
        genTotal: r9(st.genTotal + rr), exp: r9((st.exp || 0) + rr), tries: (st.tries || 0) + (rr > 0 ? 1 : 0),
        bank: quota > 0 ? Math.round((st.bank + (+rec.did || 0) - quota) * 100) / 100 : 0,
        prevBooking: rec.nextBooking || "",
        wkStart: st.wkStart, wkDone: (st.wkDone || 0) + (wk && done ? 1 : 0),
      };
    }
    return { days, next: st, gen };
  }

  /*
    サイクル。決まった中身を順番に回す。やった日だけ次へ進む。
      cycle = { items: ["過去の語彙", "未来の語彙", ...], anchorDate, anchorIndex }
    anchorDate の日は anchorIndex 番目で、そこから完了した日の数だけ進む。
    休んだ日は進まないので、回す中身に偏りが出ない。
  */
  function cycleIndex(cycle, days, today) {
    if (!cycle || !Array.isArray(cycle.items) || !cycle.items.length) return null;
    const n = cycle.items.length;
    const from = cycle.anchorDate || today;
    let done = 0;
    for (const d of days) {
      if (d.date >= from && d.date < today && DONE.has(d.check)) done++;
    }
    const i = (((+cycle.anchorIndex || 0) + done) % n + n) % n;
    return { index: i, item: cycle.items[i], count: n };
  }

  /*
    サイクルの現在地と、中身ごとに最後にやった日。
    手順録のサイクル(中身が { id, name })と、行軍表の古いサイクル(中身が文)のどちらも受け取る。
    やった日だけ次へ進むのは cycleIndex と同じ。今日やった分は明日から進む。
      switches  [{ date, to, at }]  切り替えの記録(to は中身のid)。その日の朝から効く
  */
  function cycleTrack(cycle, days, today, switches) {
    if (!cycle || !Array.isArray(cycle.items) || !cycle.items.length) return null;
    const items = cycle.items.map((it, i) => typeof it === "string" ? { id: "i" + i, name: it } : { id: (it && it.id) || ("i" + i), name: (it && it.name) || "" });
    const n = items.length;
    let idx = (((+cycle.anchorIndex || 0) % n) + n) % n;
    const from = cycle.anchorDate || today;
    const sw = (switches || []).filter(x => x && x.date >= from && x.date <= today).slice()
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (String(a.at || "") < String(b.at || "") ? -1 : 1)));
    let si = 0;
    const apply = upto => { while (si < sw.length && sw[si].date <= upto) { const j = items.findIndex(it => it.id === sw[si].to); if (j >= 0) idx = j; si++; } };
    const last = new Array(n).fill(null);
    const ds = (days || []).filter(d => d.date >= from && d.date <= today).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
    for (const d of ds) {
      apply(d.date);
      if (!DONE.has(d.check)) continue;
      last[idx] = d.date;
      if (d.date < today) idx = (idx + 1) % n;
    }
    apply(today);
    return { index: idx, item: items[idx].name, id: items[idx].id, count: n, items, last };
  }

  /*
    アプリで変えたこと(overlay)を、取り込んだ定義に重ねる。アプリの画面と毎朝の計算の両方が使う。
      edits        中身の変更(名前、時間帯、攻守、省、WAVE・STAGE、実行間隔、重み、目標回数、達成要件、1日の分量、型、想定)
      events       状況の変更(休止、再開、立て直し、アーカイブなど)
      generations  世代を上げた記録
    同じ変更がNotion経由でも入ってくることがあるが、2回効いても結果は同じになる。
  */
  const EDIT_KEYS = ["name", "slot", "stance", "interval", "weight", "requirement", "quota", "goal", "kind", "assume", "minShare"];   // assume:想定(量と質の 0・50・100、きつさ、価値)。minShare:省の割り振り({省: 10分の1の数}。無ければ等分)
  function mergeOverlay(def, ov, today) {
    ov = ov || {};
    const e = ov.edits || {};
    const out = Object.assign({}, def);
    for (const k of EDIT_KEYS) if (e[k] !== undefined) out[k] = e[k];
    if (Array.isArray(e.ministries)) out.ministries = e.ministries.slice();
    if (Array.isArray(e.waves)) out.waves = e.waves.map(l => typeof l === "string" ? { label: l, url: "" } : { label: l.label || "", url: l.url || "" });
    if (e.name && e.name !== def.name) out.aliases = Array.from(new Set((def.aliases || []).concat([def.name])));
    const gens = (def.generations || []).map(g => Object.assign({}, g));
    for (const g of ov.generations || []) if (!gens.some(x => x.gen === g.gen && x.from === g.from)) gens.push(Object.assign({}, g));
    gens.sort((a, b) => (a.from < b.from ? -1 : 1));
    if (e.target !== undefined && e.target !== null && e.target !== "") {
      const cur = gens.filter(g => g.from <= today).pop();
      if (cur) cur.target = +e.target; else gens.push({ gen: 1, from: def.created, target: +e.target });
    }
    out.generations = gens;
    out.events = (def.events || []).concat(ov.events || []);
    out.cycle = ov.cycle || def.cycle || null;
    return out;
  }

  // 取り込んだタスクと、アプリで足したタスク(まだ取り込みに戻ってきていないもの)を合わせる
  // 削除の印を付けたものは除く(戻せるように、印だけで消す)
  function allDefs(defsDoc, overlay, withDeleted) {
    const defs = (defsDoc && defsDoc.tasks) || [];
    const have = new Set(defs.map(d => d.id));
    const all = defs.concat(((overlay && overlay.newTasks) || []).filter(t => !have.has(t.id)));
    if (withDeleted) return all;
    const ov = (overlay && overlay.tasks) || {};
    return all.filter(d => !(ov[d.id] && ov[d.id].deleted));
  }

  // その日の記録。アプリでつけたものがあれば、取り込んだものより優先する
  function mergedLogFor(logs, applogs, id) {
    const f = day => {
      const m = day.slice(0, 7);
      const a = (((logs || {})[m] || {})[day] || {})[id];
      const b = (((applogs || {})[m] || {})[day] || {})[id];
      if (!a && !b) return undefined;
      return Object.assign({}, a || {}, b || {});
    };
    // e14 さかのぼって付けた記録:アプリで付けた記録(check あり)のいちばん早い日。作った日より前なら、そこから数える
    let first = null;
    for (const m of Object.keys(applogs || {})) for (const d of Object.keys(applogs[m] || {})) { const r = (applogs[m][d] || {})[id]; if (r && r.check && (!first || d < first)) first = d; }
    f.first = first;
    return f;
  }

  // その日の世代の目標回数
  function targetAt(def, day) {
    const g = (def.generations || []).filter(x => x.from <= day).sort((a, b) => (a.from < b.from ? -1 : 1)).pop();
    return g && g.target != null ? +g.target : null;
  }

  // 記録の束(月ごとのファイルを合わせたもの)から、logFor を作る
  function makeLogFor(logs, taskId) {
    return day => {
      const month = logs[day.slice(0, 7)];
      const d = month && month[day];
      return d ? d[taskId] : undefined;
    };
  }


  // ── STAGE・WAVEの状態で、タスクを効かせるかどうか ──
  // ページの状態の記録(statusLog)から「進行中」の期間を出し、結びついたタスクに gate を付ける
  function gateOpen(g, day){ return g.ranges.some(([a, z]) => day >= a && (!z || day < z)); }
  // ページの中でタスクを待機させた期間(holds:[{from, to}])を、そのページの進行中の期間から差し引く
  function subtractHolds(ranges, holds){
    let out = ranges.map(r => r.slice());
    for (const h of holds || []) {
      if (!h || !h.from) continue;
      const hz = h.to || null, next = [];
      for (const [a, z] of out) {
        // 待機の前の部分
        if (h.from > a) next.push([a, z && z < h.from ? z : h.from]);
        // 待機の後の部分
        if (hz && (!z || hz < z)) next.push([hz > a ? hz : a, z]);
      }
      out = next.filter(([a, z]) => !z || a < z);
    }
    return out;
  }
  const heldOn = (holds, day) => (holds || []).some(h => h && h.from && day >= h.from && (!h.to || day < h.to));
  // ALERT(防衛省の緊急対応)は、発生・対応中のあいだ効き、収束したら外れる
  // RAID(防衛省の主体的な侵攻)は、侵攻中のあいだ効き、制圧したら外れる
  const normSt = s => (s === "未着手" || s === "計画中" || !s) ? "作成中" : (s === "発生" || s === "対応中" || s === "侵攻中") ? "進行中" : (s === "収束" || s === "振り返り済み" || s === "制圧" || s === "引き渡し済み") ? "クリア" : s;
  // overlay を渡すと、タスクの設定で直した結びつき(STAGE・WAVE・省)で判定する(直す前の古い結びつきで判定しないように)
  function applyGates(defs, pagesDoc, overlay){
    const ps = ((pagesDoc && pagesDoc.pages) || []).filter(p => !p.deleted && !p.imported && (p.kind === "STAGE" || p.kind === "WAVE" || p.kind === "ALERT" || p.kind === "RAID"));
    // 省アプリに無いSTAGE・WAVEのタスクも待機中にする(strictFrom の日から。それより前は書き換えない)
    const strict = pagesDoc && pagesDoc.strictFrom;
    if (!ps.length && !strict) return defs;
    const all = ((pagesDoc && pagesDoc.pages) || []);
    const tagOf = p => { let c = p, g = 0; while (c && g++ < 50) { if (String(c.parent).indexOf("m:") === 0) return c.parent.slice(2); const pid = c.parent; c = all.find(x => x.id === pid); } return null; };
    const byId = new Map(ps.map(p => [p.id, p]));
    const byKey = new Map(ps.map(p => [tagOf(p) + "|" + String(p.label).toUpperCase(), p]));
    return defs.map(d0 => {
      const ed = overlay && overlay.tasks && overlay.tasks[d0.id] && overlay.tasks[d0.id].edits;
      const d = ed && (Array.isArray(ed.waves) || Array.isArray(ed.ministries))
        ? Object.assign({}, d0, Array.isArray(ed.waves) ? { waves: ed.waves } : {}, Array.isArray(ed.ministries) ? { ministries: ed.ministries } : {}) : d0;
      // 結びついたページ(リンクでもラベルでも)を作った日から、決まりに従う。
      // 待機中が解けるのは、省アプリでページを進行中にしているあいだだけ
      const linked = [], orphans = [];
      for (const w of d.waves || []) {
        const m = /#page=([\w-]+)/.exec((w && w.url) || "");
        let p = m ? byId.get(m[1]) : null, explicit = !!p;
        const lab = String((w && w.label) || w || "").replace(/\s+/g, "").toUpperCase();
        if (!p) { for (const t of d.ministries || []) { p = byKey.get(t + "|" + lab); if (p) break; } }
        if (p && !linked.some(x => x.p === p)) linked.push({ p, explicit });
        else if (!p && strict && /^(STAGE|WAVE|ALERT|RAID)\d/.test(lab) && orphans.indexOf(lab) < 0) orphans.push(lab);
      }
      // STAGE・WAVEに結びついていないタスクも待機中(strictFrom の日から)。参謀本部の作戦期のタスクは作戦期のもとにあるので外す
      if (!linked.length && !orphans.length) {
        if (!strict || d0.staff) return d0;
        const why0 = [{ id: null, label: "(結びつきなし)", title: "", status: "結びつきなし", link: "なし", rule: "STAGE・WAVEに結びついていないので、" + strict + " から待機中(省アプリで結びつけると出ます)", from: strict }];
        return Object.assign({}, d0, { gate: { start: strict, ranges: [], pages: [{ id: null, label: "STAGE・WAVEへの結びつき", title: "", status: "結びつきなし" }] }, gateWhy: why0 });
      }
      const ranges = []; let start = null, why = [];
      for (const { p, explicit } of linked) {
        const log = (p.statusLog && p.statusLog.length ? p.statusLog : [{ date: p.created || "2000-01-01", status: p.status }]).slice().sort((a, b) => a.date < b.date ? -1 : 1);
        const from = log[0].date;
        const holds = ((p.holds || {})[d0.id]) || [], hold = holds.filter(h => h && h.from && !h.to).slice(-1)[0] || null;
        why.push({ id: p.id, label: p.label, title: p.title || "", status: normSt(p.status), link: explicit ? "リンク" : "ラベル",
          rule: "ページを作った日から従う(省アプリで進行中にしているあいだだけ効く)" + (hold ? "。このページでは待機させている" + (hold.reason ? "(" + hold.reason + ")" : "") : ""),
          from: from || null, hold });
        if (!from) continue;
        if (!start || from < start) start = from;
        const pr = []; log.forEach((x, i) => { if (normSt(x.status) === "進行中") pr.push([x.date, log[i + 1] ? log[i + 1].date : null]); });
        subtractHolds(pr, holds).forEach(r => ranges.push(r));
      }
      if (orphans.length && (!start || strict < start)) start = strict;
      orphans.forEach(l => why.push({ id: null, label: l, title: "", status: "省アプリに無い", link: "ラベル", rule: "省アプリに無いSTAGE・WAVEなので、" + strict + " から待機中", from: strict }));
      if (!start) return Object.assign({}, d0, { gateWhy: why });
      const info = linked.map(({ p }) => ({ id: p.id, label: p.label, title: p.title || "", status: normSt(p.status), holds: ((p.holds || {})[d0.id]) || [] }))
        .concat(orphans.map(l => ({ id: null, label: l, title: "", status: "省アプリに無い" })));
      return Object.assign({}, d0, { gate: { start, ranges, pages: info }, gateWhy: why });
    });
  }

  // 今日、STAGE・WAVEを待っていて効力の無いタスクか。待っているもの(進行中でないページ)を返す
  function waitingOn(def, day){
    const g = def && def.gate; if (!g || day < g.start || gateOpen(g, day)) return null;
    // 進行中でないページと、進行中でもこのタスクを待機させているページ
    return (g.pages || []).filter(p => p.status !== "進行中" || heldOn(p.holds, day)).map(p => p.status === "進行中" && heldOn(p.holds, day)
      ? Object.assign({}, p, { status: "待機させている", hold: (p.holds || []).filter(h => heldOn([h], day)).slice(-1)[0] }) : p);
  }
  const ENGINE_VERSION = "2026-12-23 e14";
  return { ENGINE_VERSION, weeklySpec, ratioOf, subtractHolds, heldOn, waitingOn, applyGates, gateOpen, replay, makeLogFor, cycleIndex, cycleTrack, mergeOverlay, allDefs, mergedLogFor, targetAt, nextStatus, isDue, addDays, daysBetween, DONE, EXCUSED, AUTO_DONE, GENERATED, RULES };
});
