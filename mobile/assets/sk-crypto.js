/* A-17 P3 — sk-crypto.js: giải mã dữ liệu N3+ đã mã hóa lúc build (AES-256-GCM).
   Dùng chung cho cả 2 bản (web nạp "mobile/assets/sk-crypto.js",
   mobile nạp "assets/sk-crypto.js"). Không phụ thuộc thư viện nào ngoài
   WebCrypto (crypto.subtle) + fetch; chạy được cả khi mất mạng nếu chìa
   đã cache trên máy.
   - Chìa khóa KHÔNG nằm trong file này: lấy 1 lần từ server qua function
     getPremiumDataKey (chỉ Premium đang hoạt động mới được cấp), cất vào
     localStorage "sk_data_key_v1" {keyVersion, key, untilMs}.
   - Envelope: {"__skenc":1,"v":1,"kind":"...","count":N,"iv":"<b64>",
     "data":"<b64 ct||tag>"} — data = ciphertext || authTag 16B.
   - Tài khoản free / chưa có chìa: dữ liệu mã hóa GIỮ NGUYÊN dạng envelope,
     các hàm skArr/skCount/skPlainObj cho phép UI hiển thị số lượng + trạng
     thái khóa mà không crash; KHÔNG lộ nội dung.
   - Hết hạn Premium: chìa cache hết hiệu lực theo untilMs (lifetime có
     untilMs null = không hết hạn); lần giải mã tiếp theo sẽ gọi server lại
     và bị từ chối -> dữ liệu ở lại dạng envelope. */
(function(){
  "use strict";
  var KEY_VERSION = "v1-20261205";
  var LS_KEY = "sk_data_key_v1";
  var FN_URL = "https://asia-northeast1-donghung-3208d.cloudfunctions.net/getPremiumDataKey";

  /* ---------- Nhận diện envelope + đọc an toàn (không crash) ---------- */
  function isEnvelope(v){
    return !!v && typeof v === "object" && v.__skenc === 1;
  }
  /* Mảng plaintext, hoặc [] khi còn là envelope / chưa nạp. */
  function skArr(v){ return Array.isArray(v) ? v : []; }
  /* Số lượng: mảng -> length; envelope -> count ghi trong envelope. */
  function skCount(v){
    if(Array.isArray(v)) return v.length;
    if(isEnvelope(v)) return v.count || 0;
    return 0;
  }
  /* Object plaintext (vd 1 SET đề, 1 ngân hàng đề dạng object), hoặc null
     khi còn là envelope / mảng / chưa nạp. */
  function skPlainObj(v){
    if(!v || typeof v !== "object" || Array.isArray(v) || isEnvelope(v)) return null;
    return v;
  }

  /* ---------- base64 <-> bytes ---------- */
  function b64ToBytes(b64){
    var bin = atob(b64), len = bin.length, out = new Uint8Array(len);
    for(var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ---------- Quản lý chìa khóa ---------- */
  var memKey = null;   /* {key, keyVersion, untilMs} */
  var inflight = null; /* Promise<string|null> đang gọi server (chống gọi dồn) */
  var fetcher = null;  /* fn() -> Promise<{key,keyVersion,untilMs}|null> (mỗi bản tự gán) */
  function setKeyFetcher(fn){ fetcher = fn; }
  function lsLoad(){
    try{
      var raw = localStorage.getItem(LS_KEY);
      if(!raw) return null;
      var o = JSON.parse(raw);
      if(!o || o.keyVersion !== KEY_VERSION || !o.key) return null;
      return o;
    }catch(e){ return null; }
  }
  function lsSave(o){ try{ localStorage.setItem(LS_KEY, JSON.stringify(o)); }catch(e){} }
  function keyValid(o){
    if(!o || !o.key || o.keyVersion !== KEY_VERSION) return false;
    if(o.untilMs != null && !(o.untilMs > Date.now() + 60000)) return false;
    return true;
  }
  /* Trả base64 chìa khóa, hoặc null khi không có / không lấy được.
     Không throw, không mở bảng đăng nhập — caller tự xử lý trạng thái khóa. */
  function ensureKey(){
    if(keyValid(memKey)) return Promise.resolve(memKey.key);
    var cached = lsLoad();
    if(keyValid(cached)){ memKey = cached; return Promise.resolve(cached.key); }
    if(inflight) return inflight;
    if(typeof fetcher !== "function") return Promise.resolve(null);
    inflight = Promise.resolve().then(function(){ return fetcher(); }).then(function(res){
      inflight = null;
      if(res && res.key && res.keyVersion === KEY_VERSION){
        memKey = {key: res.key, keyVersion: res.keyVersion, untilMs: (res.untilMs == null ? null : res.untilMs)};
        lsSave(memKey);
        return memKey.key;
      }
      return null;
    }).catch(function(){ inflight = null; return null; });
    return inflight;
  }
  function hasKey(){
    if(keyValid(memKey)) return true;
    return keyValid(lsLoad());
  }
  function clearKey(){
    memKey = null;
    try{ localStorage.removeItem(LS_KEY); }catch(e){}
  }
  /* Lấy chìa nền, lỗi thì im lặng (mở mục khóa lần đầu sẽ thử lại). */
  function prefetchKey(){ try{ ensureKey().catch(function(){}); }catch(e){} }

  /* ---------- Giải mã ---------- */
  function decryptEnvelope(env){
    return ensureKey().then(function(keyB64){
      if(!keyB64) return Promise.reject(new Error("sk-crypto: no-key"));
      var rawKey = b64ToBytes(keyB64);
      return crypto.subtle.importKey("raw", rawKey, {name: "AES-GCM"}, false, ["decrypt"]).then(function(key){
        var data = b64ToBytes(env.data);
        return crypto.subtle.decrypt({name: "AES-GCM", iv: b64ToBytes(env.iv)}, key, data);
      }).then(function(pt){
        return JSON.parse(new TextDecoder().decode(pt));
      });
    });
  }
  /* Giải mã envelope ở holder[prop] rồi thay tại chỗ. Trả true khi xong
     (hoặc vốn đã là plaintext), false khi không giải được (giữ envelope). */
  function unlockInto(holder, prop){
    var v = holder ? holder[prop] : null;
    if(!isEnvelope(v)) return Promise.resolve(true);
    return decryptEnvelope(v).then(function(plain){
      holder[prop] = plain;
      return true;
    }).catch(function(){ return false; });
  }
  function unlockVocabMinna(){
    if(typeof window === "undefined" || !window.VOCAB_MINNA) return Promise.resolve(true);
    return Promise.all([
      unlockInto(window.VOCAB_MINNA, "N3"),
      unlockInto(window.VOCAB_MINNA, "N2")
    ]).then(function(rs){ return rs[0] && rs[1]; });
  }
  function unlockVocabN1(){
    if(typeof window === "undefined") return Promise.resolve(true);
    return unlockInto(window, "VOCAB_N1");
  }
  function unlockGrammar(){
    if(typeof window === "undefined" || !window.GRAMMAR_DATA) return Promise.resolve(true);
    return Promise.all([
      unlockInto(window.GRAMMAR_DATA, "N3"),
      unlockInto(window.GRAMMAR_DATA, "N2"),
      unlockInto(window.GRAMMAR_DATA, "N1")
    ]).then(function(rs){ return rs[0] && rs[1] && rs[2]; });
  }
  function unlockExamBank(lv){
    if(typeof window === "undefined") return Promise.resolve(true);
    return unlockInto(window, "JLNEW_" + lv);
  }
  function unlockWritten(lv){
    if(typeof window === "undefined") return Promise.resolve(true);
    var sets = window["WRITTEN_" + lv + "_SETS"];
    if(!sets) return Promise.resolve(true);
    var jobs = [];
    ["3", "4", "5", "6", "7", "8", "9"].forEach(function(n){ jobs.push(unlockInto(sets, n)); });
    return Promise.all(jobs).then(function(rs){
      for(var i = 0; i < rs.length; i++) if(!rs[i]) return false;
      return true;
    });
  }
  function unlockOfficialN3(){
    if(typeof window === "undefined") return Promise.resolve(true);
    return Promise.all([
      unlockInto(window, "JLNEW_N3_OFFICIAL_WRITTEN"),
      unlockInto(window, "LISTEN_EXAM_N3")
    ]).then(function(rs){ return rs[0] && rs[1]; });
  }
  /* Shadowing: giải entry.enc (tail t>=30) rồi gộp vào entry.
     practice/fill suy ra từ subs đầy đủ (khớp đúng file gốc: practice =
     subs.slice(), fill = subs.filter(blank) — đã kiểm chứng 191/191 bài).
     _skDec chống giải 2 lần (gộp trùng tail). */
  function unlockSvEntry(entry){
    if(!entry || !isEnvelope(entry.enc) || entry._skDec) return Promise.resolve(true);
    return decryptEnvelope(entry.enc).then(function(tail){
      var head = Array.isArray(entry.subs) ? entry.subs : [];
      var full = head.concat(tail);
      entry.subs = full;
      entry.practice = full.slice();
      entry.fill = full.filter(function(s){ return !!s.blank; });
      entry._skDec = true;
      return true;
    }).catch(function(){ return false; });
  }
  /* Tổng số câu của 1 bài shadowing (đã giải -> subs.length; chưa giải ->
     head + enc.count) — dùng khi cần hiển thị, thẻ video dùng SV_VIDEOS.lines. */
  function svTotalSubs(entry){
    if(!entry) return 0;
    var n = skArr(entry.subs).length;
    if(isEnvelope(entry.enc) && !entry._skDec) n += entry.enc.count || 0;
    return n;
  }

  /* Số lượng hiển thị cho mục khóa (chỉ là con số, không phải nội dung):
     đếm từ dữ liệu gốc trước khi mã hóa. */
  var META = {
    vocabLessons: {N3: 12, N2: 12, N1: 24},
    vocabWords: {N3: 881, N2: 2284, N1: 4813},
    grammar: {N3: 72, N2: 72, N1: 72},
    examBankQ: {N3: 93, N2: 91, N1: 76}
  };

  window.SKCrypto = {
    KEY_VERSION: KEY_VERSION,
    FN_URL: FN_URL,
    isEnvelope: isEnvelope,
    skArr: skArr,
    skCount: skCount,
    skPlainObj: skPlainObj,
    setKeyFetcher: setKeyFetcher,
    ensureKey: ensureKey,
    hasKey: hasKey,
    clearKey: clearKey,
    prefetchKey: prefetchKey,
    decryptEnvelope: decryptEnvelope,
    unlockInto: unlockInto,
    unlockVocabMinna: unlockVocabMinna,
    unlockVocabN1: unlockVocabN1,
    unlockGrammar: unlockGrammar,
    unlockExamBank: unlockExamBank,
    unlockWritten: unlockWritten,
    unlockOfficialN3: unlockOfficialN3,
    unlockSvEntry: unlockSvEntry,
    svTotalSubs: svTotalSubs,
    META: META
  };
})();
