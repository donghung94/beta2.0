/* Chat 1:1 admin — phía học viên + FCM push (W1, chat v1).
   File tải lười qua ensureAdminChat() khi mở chat lần đầu; KHÔNG nằm trong
   startup. Chạy ngoài IIFE script chính nên CHỈ dùng global thật:
   window.firebase (compat 10.12.2), window.SKSync, DOM theo id.
   showOv/hideOv của app được truyền vào qua open({showOv, hideOv});
   không có hook thì tự đóng/mở overlay bằng class (dự phòng).
   Collection/function/hằng số theo DESIGN.md (đóng băng 22/11/2026).
   03/12 13:19 (user đổi quyết định 22/11 18:38): tài khoản admin mở "Nhắn
   admin" thì hiện THẲNG danh sách cuộc trò chuyện (tên học viên + tin cuối +
   badge chưa đọc, chưa đọc lên đầu — dùng lại SKAdminInbox.mountList), bấm
   vào từng người mới mở khung chat của người đó. Admin vẫn không gửi được
   từ khung học viên (server bắt admin phải có toUid) nên khung chat học viên
   không dùng cho admin nữa. */
(function(){
  "use strict";

  var VAPID_PUBLIC_KEY = "BPICdAcAQrh5USYs7EUC5XUW4YUpmUa-JUBcuSEZwxGAiHDHjO_fI39UVI4obh9nC290SdphngpjEARS0pcJLKA";
  var MESSAGING_URL = "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js";
  var INBOX_URL = "assets/admin-chat-inbox.js"; /* danh sách hộp thư admin — cùng đường tương đối như index ensureAdminInbox */
  var SW_URL = "firebase-messaging-sw.js"; /* cạnh mobile/index.html → scope /mobile/ */
  var DEVICE_KEY = "sk_device_id";
  var PUSH_ASKED_KEY = "sk_ac_push_asked";
  var SEND_GAP_MS = 3000; /* giãn cách client, mirror sendChat() phòng chat */
  var ADMIN_UIDS = ["xSqrzV8AKHdi8yNs0mlcw885N492", "kymtRAzDs9RefxtoREh5sa6fE142"]; /* khớp ADMIN_UIDS trong index + rules isAdmin() */

  var uid = null, hooks = null, isOpen = false;
  var adminView = false; /* đang mở HỘP THƯ (danh sách cuộc trò chuyện) với tài khoản admin — không có khung gửi */
  var msgUnsub = null, msgUid = null, threadUnsub = null, threadUid = null;
  var firstSnapshot = false, sending = false, lastSendAt = 0;
  var lastMarkedMsgAt = 0, unreadCount = 0, msgListenerFailed = false;
  var seenByAdminAtMs = 0; /* mốc admin đã đọc tới (ms) — doc thread seenByAdminAt; 0 = chưa có */
  var lastMsgDocs = []; /* cache snapshot tin nhắn — vẽ lại khi xoá lỗi */
  var deleteBound = false, deleteMenuNode = null, deleteMsgId = null;
  var suppressClickUntil = 0, menuOpenedAt = 0;
  var messagingReady = null, messagingBound = false, authBound = false, eventsBound = false;

  function $(id){ return document.getElementById(id); }
  function db(){ return (window.firebase && firebase.firestore) ? firebase.firestore() : null; }
  function currentUid(){
    try{
      var u = (window.firebase && firebase.auth) ? firebase.auth().currentUser : null;
      return u ? u.uid : "";
    }catch(_){ return ""; }
  }
  function isAdminUid(u){ return !!u && ADMIN_UIDS.indexOf(u) >= 0; }

  /* deviceId: SKSync.getDeviceId() là global duy nhất trỏ vào getDeviceId()
     trong IIFE script chính (dòng ~22643 baseline); dự phòng đọc/tạo
     localStorage sk_device_id cùng định dạng "dev-<base36>-<random>". */
  function deviceId(){
    try{
      if(window.SKSync && SKSync.getDeviceId) return SKSync.getDeviceId();
    }catch(_){}
    try{
      var d = window.localStorage.getItem(DEVICE_KEY);
      if(!d){
        d = "dev-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        window.localStorage.setItem(DEVICE_KEY, d);
      }
      return d;
    }catch(_){ return "dev-web"; }
  }

  function showOverlay(){
    var ov = $("adminChatOverlay");
    if(!ov) return;
    if(hooks && hooks.showOv) hooks.showOv(ov);
    else { ov.classList.add("open"); ov.setAttribute("aria-hidden", "false"); }
  }
  function hideOverlay(){
    var ov = $("adminChatOverlay");
    if(!ov) return;
    if(hooks && hooks.hideOv) hooks.hideOv(ov);
    else { ov.classList.remove("open"); ov.setAttribute("aria-hidden", "true"); }
  }

  /* ---------- Badge chưa đọc (tile Home + hàng Cá nhân): số NGƯỜI GỬI
     (kiểu Facebook) — phía học viên chỉ có 1 người gửi là admin nên badge
     chỉ hiện 1 khi có tin chưa đọc, ẩn khi không có (không hiện số tin). */
  function setBadges(n){
    n = (n > 0) ? 1 : 0;
    var t = String(n);
    var a = $("acTileBadge"), b = $("acMeBadge");
    if(a){ a.textContent = t; a.hidden = !(n > 0); }
    if(b){ b.textContent = t; b.hidden = !(n > 0); }
  }

  /* Listener doc thread sk_chats/{uid}: bắt đầu khi mở chat lần đầu, giữ
     suốt phiên. Mẫu premiumWatchStart — guard đăng ký trùng theo uid. */
  function startThreadListener(){
    if(!uid || !db()) return;
    if(threadUnsub && threadUid === uid) return;
    stopThreadListener();
    threadUid = uid;
    threadUnsub = db().collection("sk_chats").doc(uid).onSnapshot(function(snap){
      var d = (snap && snap.exists) ? snap.data() : null;
      unreadCount = d ? (d.unreadUser || 0) : 0;
      setBadges(unreadCount);
      var seen = d ? (typeof d.seenByAdminAt === "number" ? d.seenByAdminAt : 0) : 0;
      if(seen !== seenByAdminAtMs){ seenByAdminAtMs = seen; updateSeenLabel(); }
      /* F2 (03/12): thread listener CHỈ là dự phòng khi messages listener
         không chạy (msgUnsub == null) hoặc đã lỗi — khi messages listener
         đang chạy khỏe thì maybeMarkRead đã mark tin mới, gọi thêm ở đây
         thành 2 lần/tin. */
      if(isOpen && unreadCount > 0 && (msgUnsub == null || msgListenerFailed)) markRead();
    }, function(){ /* lỗi listener badge: im lặng, refreshBadge lần sau thử lại */ });
  }
  function stopThreadListener(){
    try{ if(threadUnsub) threadUnsub(); }catch(_){}
    threadUnsub = null; threadUid = null;
  }

  /* Badge từ lúc đăng nhập (không cần mở chat trước): bắt đầu listener doc
     thread để badge 1/0 cập nhật realtime khi có tin mới. Lũy đẳng — gọi
     thừa vô hại; đăng xuất thì bindAuthWatcher tự dừng + xóa badge. */
  function startBadge(){
    var u = currentUid();
    if(!u) return false;
    if(u !== uid){
      stopMsgListener();
      stopThreadListener();
      uid = u;
      lastMarkedMsgAt = 0;
      unreadCount = 0;
      seenByAdminAtMs = 0;
    }
    bindAuthWatcher();
    startThreadListener();
    askPushEarly();
    return true;
  }

  /* ---------- Trạng thái trong overlay ---------- */
  function showStatus(txt){ var el = $("acChatStatus"); if(el) el.textContent = txt || ""; }
  function showError(txt){
    var box = $("acChatError"), tx = $("acChatErrorTxt");
    if(tx) tx.textContent = txt || "";
    if(box) box.hidden = !txt;
  }
  function setHint(txt){ var el = $("acChatHint"); if(el) el.textContent = txt || ""; }

  /* ---------- Tin nhắn realtime ---------- */
  function startMsgListener(){
    if(!uid || !db()) return;
    if(msgUnsub && msgUid === uid) return;
    stopMsgListener();
    msgUid = uid;
    firstSnapshot = false;
    msgListenerFailed = false;
    showStatus("Đang tải…");
    showError("");
    msgUnsub = db().collection("sk_chats").doc(uid).collection("messages")
      .orderBy("createdAt", "desc").limit(100)
      .onSnapshot(function(snap){
        var docs = snap ? snap.docs.slice() : [];
        docs.reverse(); /* vẽ cũ → mới */
        renderMessages(docs);
        if(!firstSnapshot){
          firstSnapshot = true;
          showStatus(docs.length ? "" : "Chưa có tin nhắn nào — nhắn cho admin nhé.");
        }
        maybeMarkRead(docs);
      }, function(){
        /* Lỗi listener: hủy listener cũ rồi hiện lỗi + Thử lại. */
        stopMsgListener();
        msgListenerFailed = true;
        if(!firstSnapshot) showStatus("");
        showError("Không tải được tin nhắn — kiểm tra mạng rồi thử lại nhé.");
      });
  }
  function stopMsgListener(){
    try{ if(msgUnsub) msgUnsub(); }catch(_){}
    msgUnsub = null; msgUid = null;
  }

  function scrollBox(){
    var list = $("acChatList");
    if(!list) return null;
    if(list.closest) return list.closest(".detailbody") || list.parentElement;
    return list.parentElement;
  }
  function scrollListBottom(){
    var box = scrollBox();
    if(box) box.scrollTop = box.scrollHeight;
  }
  function fmtTime(ts){
    try{
      if(!ts || !ts.toDate) return "";
      return ts.toDate().toLocaleTimeString("vi-VN", {hour: "2-digit", minute: "2-digit"});
    }catch(_){ return ""; }
  }
  function renderMessages(docs){
    var list = $("acChatList");
    if(!list) return;
    lastMsgDocs = docs;
    var box = scrollBox();
    var nearBottom = true;
    if(box) nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 140;
    var first = !list.hasChildNodes();
    while(list.firstChild) list.removeChild(list.firstChild);
    docs.forEach(function(doc){
      var m = doc.data() || {};
      var mine = (m.from === "user");
      var row = document.createElement("div");
      row.className = "chatmsg" + (mine ? " mine" : "");
      row.setAttribute("data-msg-id", doc.id);
      if(mine) row.setAttribute("data-ac-del", "1"); /* học viên chỉ xoá được tin mình gửi */
      var av = document.createElement("span");
      av.className = "c-av";
      av.textContent = mine ? "Bạn" : "SK";
      var bub = document.createElement("div");
      bub.className = "c-bub";
      var nm = document.createElement("b");
      var t = fmtTime(m.createdAt);
      nm.textContent = (mine ? "Bạn" : "Admin SoraKanji") + (t ? " · " + t : "");
      var p = document.createElement("p");
      p.textContent = m.text || ""; /* textContent — không chèn HTML từ tin nhắn */
      bub.appendChild(nm);
      bub.appendChild(p);
      row.appendChild(av);
      row.appendChild(bub);
      list.appendChild(row);
    });
    if(first || nearBottom) scrollListBottom();
    if(!deleteBound){ deleteBound = true; bindDeleteMenu(); }
    updateSeenLabel();
  }

  /* ---------- "Đã xem" (phía học viên) ----------
     Chỉ hiện dưới tin CUỐI CÙNG do mình gửi, và chỉ khi tin cuối toàn khung
     cũng là của mình (tin cuối là của admin → không hiện), khi
     seenByAdminAt >= createdAt của tin đó. Cập nhật bằng thao tác DOM trực
     tiếp — KHÔNG render lại danh sách, KHÔNG chạm scrollTop. Nhãn là con
     của row (.chatmsg là flex-row nên cần flex-wrap:wrap + flex-basis 100%
     để nhãn xuống dòng dưới bong bóng, căn phải). */
  function updateSeenLabel(){
    var list = $("acChatList");
    if(!list) return;
    var olds = list.querySelectorAll(".c-seen");
    for(var i = 0; i < olds.length; i++){
      if(olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
    }
    var rows = list.querySelectorAll(".chatmsg.mine");
    for(var j = 0; j < rows.length; j++){ rows[j].style.flexWrap = ""; }
    if(!lastMsgDocs || !lastMsgDocs.length) return;
    var last = lastMsgDocs[lastMsgDocs.length - 1];
    var lm = (last && last.data) ? last.data() : null;
    if(!lm || lm.from !== "user") return; /* tin cuối là của admin → không hiện */
    var at = (lm.createdAt && lm.createdAt.toMillis) ? lm.createdAt.toMillis() : 0;
    if(!at || seenByAdminAtMs < at) return;
    if(!rows.length) return;
    var row = rows[rows.length - 1];
    if(last.id && row.getAttribute("data-msg-id") !== last.id) return;
    var el = document.createElement("div");
    el.className = "c-seen";
    el.style.cssText = "display:block; flex:0 0 100%; font-size:11.5px; opacity:.7; text-align:right; margin-top:2px;";
    el.textContent = "Đã xem";
    row.style.flexWrap = "wrap";
    row.appendChild(el);
  }

  /* ---------- Xoá tin nhắn (nhấn giữ / chuột phải / bấm vào tin mình gửi) ---------- */
  /* Menu xoá: 1 div dùng chung, gắn vào body (không nằm trong #acChatList
     vì renderMessages vẽ lại toàn bộ danh sách mỗi snapshot). */
  function getDeleteMenu(){
    if(deleteMenuNode) return deleteMenuNode;
    var m = document.createElement("div");
    m.id = "acDelMenu";
    m.style.cssText = "position:fixed; z-index:999; display:none; min-width:170px; background:var(--card,#fff); border:1px solid var(--line,#e8e2da); border-radius:12px; box-shadow:0 10px 30px rgba(0,0,0,.25); padding:6px;";
    var del = document.createElement("button");
    del.type = "button";
    del.setAttribute("data-act", "del");
    del.style.cssText = "display:block; width:100%; text-align:left; font:inherit; font-size:14.5px; font-weight:700; color:#d32f2f; background:none; border:none; padding:10px 12px; cursor:pointer;";
    del.textContent = "Xoá tin nhắn";
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.setAttribute("data-act", "cancel");
    cancel.style.cssText = "display:block; width:100%; text-align:left; font:inherit; font-size:14.5px; color:var(--ink,#241f1a); background:none; border:none; padding:10px 12px; cursor:pointer;";
    cancel.textContent = "Huỷ";
    del.addEventListener("click", function(){ var msgId = deleteMsgId; hideDeleteMenu(); confirmDeleteMessage(msgId); });
    cancel.addEventListener("click", function(){ hideDeleteMenu(); });
    m.appendChild(del);
    m.appendChild(cancel);
    document.body.appendChild(m);
    deleteMenuNode = m;
    return m;
  }
  function showDeleteMenu(msgId, x, y){
    if(!msgId) return;
    deleteMsgId = msgId;
    menuOpenedAt = Date.now();
    var m = getDeleteMenu();
    m.style.display = "block";
    var w = m.offsetWidth || 180, h = m.offsetHeight || 90;
    var left = Math.max(8, Math.min(x, window.innerWidth - w - 8));
    var top = Math.max(8, Math.min(y, window.innerHeight - h - 8));
    m.style.left = left + "px";
    m.style.top = top + "px";
  }
  function hideDeleteMenu(){
    if(deleteMenuNode) deleteMenuNode.style.display = "none";
    deleteMsgId = null;
  }
  function deleteRowEl(msgId){
    var list = $("acChatList");
    if(!list || !msgId) return null;
    var rows = list.querySelectorAll("[data-msg-id]");
    for(var i = 0; i < rows.length; i++){
      if(rows[i].getAttribute("data-msg-id") === msgId) return rows[i];
    }
    return null;
  }
  function confirmDeleteMessage(msgId){
    if(!msgId) return;
    if(!window.confirm("Xoá tin nhắn này? Tin đã xoá sẽ biến mất ở cả 2 phía.")) return;
    deleteMessage(msgId);
  }
  function deleteMessage(msgId){
    if(!uid || !msgId) return;
    var call;
    try{
      call = firebase.app().functions("asia-northeast1").httpsCallable("deleteAdminChatMessage")({uid: uid, msgId: msgId});
    }catch(_){
      setHint("Chưa xoá được — thử lại nhé.");
      return;
    }
    /* Xoá lạc quan khỏi khung chat; snapshot sẽ xác nhận. Lỗi thì vẽ lại từ cache. */
    var row = deleteRowEl(msgId);
    if(row && row.parentNode) row.parentNode.removeChild(row);
    call.then(function(){ /* snapshot vẽ lại không còn tin này */ }).catch(function(err){
      var code = (err && err.code) || "";
      if(code === "permission-denied") setHint("Bạn chỉ xoá được tin do mình gửi.");
      else if(code === "not-found") setHint("Tin nhắn này không còn nữa.");
      else if(code === "unauthenticated") setHint("Phiên đăng nhập hết hạn — đăng nhập lại rồi thử lại nhé.");
      else setHint("Chưa xoá được — kiểm tra mạng rồi thử lại nhé.");
      renderMessages(lastMsgDocs);
    });
  }
  function deletableRowOf(target){
    if(!target || !target.closest) return null;
    var row = target.closest("[data-msg-id]");
    if(!row) return null;
    if(!row.getAttribute("data-ac-del")) return null;
    return row;
  }
  function bindDeleteMenu(){
    var list = $("acChatList");
    if(!list) return;
    /* Chuột phải: mở menu ngay tại điểm bấm. */
    list.addEventListener("contextmenu", function(e){
      var row = deletableRowOf(e.target);
      if(!row) return;
      e.preventDefault();
      showDeleteMenu(row.getAttribute("data-msg-id"), e.clientX, e.clientY);
    });
    /* Nhấn giữ (chuột / chạm): giữ ~550ms thì mở menu; nhả/trượt thì huỷ. */
    var pressTimer = null, pressX = 0, pressY = 0;
    function pressStart(e){
      var row = deletableRowOf(e.target);
      if(!row) return;
      var p = (e.touches && e.touches[0]) || e;
      pressX = p.clientX || 0; pressY = p.clientY || 0;
      var id = row.getAttribute("data-msg-id");
      if(pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(function(){
        pressTimer = null;
        suppressClickUntil = Date.now() + 700;
        showDeleteMenu(id, pressX, pressY);
      }, 550);
    }
    function pressCancel(){
      if(pressTimer){ clearTimeout(pressTimer); pressTimer = null; }
    }
    list.addEventListener("mousedown", pressStart);
    list.addEventListener("touchstart", pressStart, {passive: true});
    list.addEventListener("mouseup", pressCancel);
    list.addEventListener("mouseleave", pressCancel);
    list.addEventListener("touchend", pressCancel);
    list.addEventListener("touchmove", pressCancel);
    /* Bấm vào tin mình gửi: mở menu (nhấn giữ vừa mở xong thì bỏ qua click này). */
    list.addEventListener("click", function(e){
      if(Date.now() < suppressClickUntil) return;
      var row = deletableRowOf(e.target);
      if(!row) return;
      showDeleteMenu(row.getAttribute("data-msg-id"), e.clientX, e.clientY);
    });
    /* Bấm ra ngoài menu thì đóng menu (bỏ qua click vừa mở menu). */
    document.addEventListener("click", function(e){
      if(!deleteMenuNode || deleteMenuNode.style.display === "none") return;
      if(Date.now() - menuOpenedAt < 300) return;
      if(deleteMenuNode.contains(e.target)) return;
      hideDeleteMenu();
    });
  }

  /* ---------- Đánh dấu đã đọc ---------- */
  function markRead(){
    if(!uid) return;
    try{
      var fn = firebase.app().functions("asia-northeast1").httpsCallable("markAdminChatRead");
      fn({uid: uid, lastSeenAt: Math.max(Date.now(), lastMarkedMsgAt)}).catch(function(){ /* best-effort */ });
    }catch(_){}
  }
  function maybeMarkRead(docs){
    if(!isOpen) return;
    for(var i = docs.length - 1; i >= 0; i--){
      var m = docs[i].data() || {};
      if(m.from === "admin"){
        var at = (m.createdAt && m.createdAt.toMillis) ? m.createdAt.toMillis() : 0;
        if(at > lastMarkedMsgAt){ lastMarkedMsgAt = at; markRead(); }
        return;
      }
    }
  }

  /* ---------- Gửi tin ---------- */
  /* Khung nhập tự giãn cao theo nội dung (tối đa ~5 dòng rồi cuộn trong):
     đặt height = auto rồi = scrollHeight, kẹp bằng max-height trong CSS. */
  function growAcInput(el){
    if(!el) return;
    var cs = null;
    try{ cs = window.getComputedStyle(el); }catch(_){}
    var max = cs ? parseFloat(cs.maxHeight) : NaN;
    if(!max || isNaN(max)) max = 127;
    el.style.height = "auto";
    var h = el.scrollHeight;
    el.style.height = Math.min(h, max) + "px";
    el.style.overflowY = h > max ? "auto" : "hidden";
  }
  function setSending(on){
    sending = on;
    var inp = $("acChatInput"), btn = $("acChatSend");
    if(inp) inp.disabled = on;
    if(btn) btn.disabled = on;
    setHint(on ? "Đang gửi…" : "");
  }
  function sendMessage(){
    if(adminView) return; /* tài khoản admin: khung này không gửi được */
    if(sending) return;
    var inp = $("acChatInput");
    if(!inp) return;
    var text = (inp.value || "").trim();
    if(!text){ setHint("Nhập tin nhắn trước khi gửi nhé."); return; }
    if(text.length > 1000){ setHint("Tin nhắn tối đa 1000 ký tự — rút gọn lại giúp mình nhé."); return; }
    var now = Date.now();
    if(now - lastSendAt < SEND_GAP_MS){
      setHint("Gửi chậm lại chút — chờ " + Math.ceil((SEND_GAP_MS - (now - lastSendAt)) / 1000) + " giây nữa.");
      return;
    }
    lastSendAt = now;
    setSending(true);
    showError("");
    var call;
    try{
      call = firebase.app().functions("asia-northeast1").httpsCallable("sendAdminChatMessage")({text: text});
    }catch(err){
      setSending(false);
      setHint("Chưa gửi được — thử lại nhé.");
      return;
    }
    call.then(function(){
      inp.value = "";
      growAcInput(inp);
      setSending(false);
      askPushAfterFirstSend();
    }).catch(function(err){
      setSending(false);
      /* Gửi lỗi: GIỮ text trong input để thử lại. */
      var code = (err && err.code) || "";
      if(code === "resource-exhausted") setHint("Bạn gửi nhanh quá — chờ vài giây rồi gửi lại nhé.");
      else if(code === "unauthenticated") setHint("Phiên đăng nhập hết hạn — đăng nhập lại rồi gửi nhé.");
      else if(code === "invalid-argument") setHint("Tin nhắn chưa hợp lệ — kiểm tra lại rồi gửi nhé.");
      else if(code === "not-found") setHint("Không kết nối được dịch vụ chat — thử lại sau nhé.");
      else setHint("Chưa gửi được — kiểm tra mạng rồi thử lại nhé.");
    });
  }

  function bindEvents(){
    if(eventsBound) return;
    eventsBound = true;
    var send = $("acChatSend"), inp = $("acChatInput"), retry = $("acChatRetry");
    if(send) send.addEventListener("click", sendMessage);
    if(inp){
      inp.addEventListener("keydown", function(e){
        if(e.key === "Enter" && !e.shiftKey){ e.preventDefault(); sendMessage(); }
      });
      inp.addEventListener("input", function(){ growAcInput(inp); });
      growAcInput(inp);
    }
    if(retry) retry.addEventListener("click", function(){
      showError("");
      if(msgListenerFailed){ msgListenerFailed = false; startMsgListener(); }
    });
  }

  /* Đăng xuất giữa phiên: dừng listener + xóa badge (app tải lại trang khi
     đăng xuất nên đây chỉ là dọn dẹp phòng hờ). */
  function bindAuthWatcher(){
    if(authBound) return;
    authBound = true;
    try{
      firebase.auth().onAuthStateChanged(function(user){
        if(!user){
          stopMsgListener();
          stopThreadListener();
          uid = null;
          isOpen = false;
          setBadges(0);
        }
      });
    }catch(_){}
  }

  /* ---------- Chế độ xem admin (quyết 03/12 13:19, thay quyết 22/11):
     tài khoản admin mở "Nhắn admin" thì hiện THẲNG danh sách cuộc trò
     chuyện (tên học viên + tin cuối + badge chưa đọc, chưa đọc lên đầu —
     dùng lại SKAdminInbox.mountList, không build danh sách mới); bấm vào
     từng người thì module hộp thư tự mở khung chat của người đó
     (openThread). Admin KHÔNG có khung gửi ở đây (server bắt admin phải
     có toUid). Hộp thư trong Bảng điều khiển (#admChatInbox) vẫn giữ
     nguyên, dùng chung 1 module — mountList tự hủy listener của container
     cũ khi đổi container. */
  function composerFoot(){
    var inp = $("acChatInput");
    if(inp && inp.closest) return inp.closest(".detailfoot");
    return null;
  }
  function setComposerVisible(vis){
    var foot = composerFoot();
    if(foot) foot.hidden = !vis;
    var inp = $("acChatInput"), btn = $("acChatSend"), hint = $("acChatHint");
    if(inp) inp.hidden = !vis;
    if(btn) btn.hidden = !vis;
    if(hint) hint.hidden = !vis;
  }
  function setOvTitle(isAdmin){
    var ov = $("adminChatOverlay");
    if(!ov) return;
    var h = ov.querySelector(".detailhead h2");
    var s = ov.querySelector(".detailhead span");
    if(h) h.textContent = isAdmin ? "Hộp thư chat" : "Nhắn tin cho admin";
    if(s) s.textContent = isAdmin ? "Tin nhắn 1:1 từ học viên" : "Đội ngũ SoraKanji sẽ trả lời bạn";
  }
  var _inboxPromise = null;
  function mountAdminInbox(){
    var box = $("acAdminInboxList");
    if(!box) return;
    if(window.SKAdminInbox){ mountAdminInboxNow(box); return; }
    if(!_inboxPromise){
      _inboxPromise = loadScript(INBOX_URL).then(function(){
        if(!window.SKAdminInbox) throw new Error("admin-chat-inbox.js không có SKAdminInbox");
        return true;
      }).catch(function(err){ _inboxPromise = null; throw err; });
    }
    _inboxPromise.then(function(){ mountAdminInboxNow(box); }).catch(function(){
      showError("Không tải được hộp thư chat — kiểm tra mạng rồi thử lại nhé.");
      var rt = $("acChatRetry");
      if(rt) rt.onclick = function(){ showError(""); mountAdminInbox(); };
    });
  }
  function mountAdminInboxNow(box){
    if(!window.SKAdminInbox || !box || !adminView) return;
    window.SKAdminInbox.mountList(box, {db: db()});
    /* Admin nhận push trên điện thoại: mở hộp thư lần đầu → đăng ký FCM
       (module tự bỏ qua trên web; lỗi push không gãy hộp thư). */
    try{ if(window.SKAdminInbox.ensureAdminPush) window.SKAdminInbox.ensureAdminPush(); }catch(_){}
  }
  function unmountAdminInbox(){
    try{ if(window.SKAdminInbox && window.SKAdminInbox.unmountList) window.SKAdminInbox.unmountList(); }catch(_){}
  }
  function showAdminView(){
    adminView = true;
    var list = $("acChatList");
    if(list){ while(list.firstChild) list.removeChild(list.firstChild); list.hidden = true; }
    setComposerVisible(false);
    showStatus("");
    showError("");
    setOvTitle(true);
    var box = $("acAdminInboxList");
    if(box) box.hidden = false;
    mountAdminInbox();
  }
  function hideAdminView(){
    adminView = false;
    setOvTitle(false);
    unmountAdminInbox();
    var box = $("acAdminInboxList");
    if(box) box.hidden = true;
    var list = $("acChatList");
    if(list) list.hidden = false;
    setComposerVisible(true);
  }

  /* ---------- Mở / đóng ---------- */
  function open(h){
    if(h && typeof h === "object") hooks = h;
    var u = currentUid();
    if(!u) return false;
    if(u !== uid){
      stopMsgListener();
      stopThreadListener();
      uid = u;
      lastMarkedMsgAt = 0;
      unreadCount = 0;
      seenByAdminAtMs = 0;
    }
    isOpen = true;
    bindEvents();
    var retry = $("acChatRetry");
    if(retry) retry.onclick = null; /* xóa handler lỗi-tải inline nếu có */
    showError("");
    showOverlay();
    bindAuthWatcher();
    if(isAdminUid(u)){
      showAdminView();
      return true;
    }
    hideAdminView();
    startThreadListener();
    startMsgListener();
    if(unreadCount > 0) markRead();
    ensurePush();
    return true;
  }
  function close(){
    isOpen = false;
    stopMsgListener(); /* badge vẫn nghe qua thread listener */
    unmountAdminInbox(); /* dừng listener sk_chats của danh sách hộp thư */
    hideOverlay();
  }

  function refreshBadge(){
    var u = currentUid();
    if(!u || !db()){ setBadges(0); return Promise.resolve(0); }
    return db().collection("sk_chats").doc(u).get().then(function(snap){
      var d = (snap && snap.exists) ? snap.data() : null;
      var n = d ? (d.unreadUser || 0) : 0;
      unreadCount = n;
      setBadges(n);
      return n;
    }).catch(function(){ return 0; });
  }

  /* ---------- FCM (mobile only) ---------- */
  /* Loader riêng của module: loadJS nằm trong IIFE script chính nên không
     gọi được từ đây — cùng ngữ nghĩa promise-cache + tải lại khi lỗi. */
  function loadScript(src){
    if(!loadScript.cache) loadScript.cache = {};
    var cache = loadScript.cache;
    if(cache[src]) return cache[src];
    cache[src] = new Promise(function(res, rej){
      var s = document.createElement("script");
      s.src = src;
      s.onload = function(){ res(true); };
      s.onerror = function(){ delete cache[src]; rej(new Error("Không tải được " + src)); };
      document.head.appendChild(s);
    });
    return cache[src];
  }
  function ensureMessaging(){
    if(window.firebase && firebase.messaging) return Promise.resolve(true);
    if(messagingReady) return messagingReady;
    messagingReady = loadScript(MESSAGING_URL).then(function(){
      if(!firebase.messaging) throw new Error("firebase-messaging-compat không có messaging");
      return true;
    }).catch(function(err){ messagingReady = null; throw err; });
    return messagingReady;
  }
  function saveToken(token){
    var u = currentUid();
    if(!u || !token || !db()) return Promise.resolve(false);
    var ts = firebase.firestore.FieldValue.serverTimestamp();
    return db().collection("sk_fcm_tokens").doc(u).collection("devices").doc(deviceId())
      .set({token: token, platform: "web", updatedAt: ts, createdAt: ts}, {merge: true})
      .then(function(){ return true; })
      .catch(function(){ return false; });
  }
  function bindMessagingEvents(){
    if(messagingBound) return;
    messagingBound = true;
    try{
      var messaging = firebase.messaging();
      if(messaging.onMessage) messaging.onMessage(function(){
        if(isOpen) return; /* chat đang mở: listener tin nhắn đã hiện tin */
        refreshBadge();
      });
      if(messaging.onTokenRefresh) messaging.onTokenRefresh(function(){
        messaging.getToken({vapidKey: VAPID_PUBLIC_KEY})
          .then(function(t){ if(t) saveToken(t); })
          .catch(function(){});
      });
    }catch(_){}
  }
  function registerPush(){
    if(!("Notification" in window) || !("serviceWorker" in navigator)) return Promise.resolve(false);
    if(Notification.permission !== "granted") return Promise.resolve(false);
    return ensureMessaging().then(function(){
      bindMessagingEvents();
      return navigator.serviceWorker.register(SW_URL).then(function(reg){
        return firebase.messaging().getToken({vapidKey: VAPID_PUBLIC_KEY, serviceWorkerRegistration: reg});
      }).then(function(token){
        if(!token) return false;
        return saveToken(token);
      });
    }).catch(function(){ return false; });
  }
  function ensurePush(){
    /* Chỉ đăng ký khi đã được cấp quyền; permission "default" thì KHÔNG hỏi
       ngay — hỏi sau khi gửi tin đầu tiên (askPushAfterFirstSend, 1 lần);
       "denied" thì bỏ qua, badge trong app làm fallback. */
    if(!currentUid()) return Promise.resolve(false);
    if(!("Notification" in window)) return Promise.resolve(false);
    if(Notification.permission !== "granted") return Promise.resolve(false);
    return registerPush();
  }
  /* Hỏi quyền push SỚM cho học viên (03/12): gọi từ startBadge() lúc đăng
     nhập/mở app, trước khi gửi tin đầu tiên — để tin trả lời từ admin tới
     được cả khi học viên chưa từng mở khung chat. Dùng chung cờ
     sk_ac_push_asked với askPushAfterFirstSend nên chỉ hỏi 1 lần duy nhất:
     đã hỏi sớm thì hỏi-sau-tin-đầu thành no-op.
     GIỚI HẠN NỀN TẢNG: lời gọi này không gắn với user gesture nên iOS có
     thể chặn prompt (permission vẫn "default", không lỗi) — khi đó badge
     trong app vẫn làm fallback; KHÔNG có cách lách phía client. */
  function askPushEarly(){
    try{
      if(window.SKAdminChatNoPush) return; /* web: không có SW nên không hỏi quyền push */
      if(isAdminUid(currentUid())) return; /* admin nhận push qua đường hộp thư, không hỏi ở đây */
      if(!("Notification" in window) || !("serviceWorker" in navigator)) return;
      if(Notification.permission !== "default") return;
      if(window.localStorage.getItem(PUSH_ASKED_KEY)) return;
      window.localStorage.setItem(PUSH_ASKED_KEY, "1");
      var pr = Notification.requestPermission();
      if(pr && pr.then) pr.then(function(p){ if(p === "granted") registerPush(); }).catch(function(){});
    }catch(_){}
  }
  function askPushAfterFirstSend(){
    try{
      if(window.SKAdminChatNoPush) return; /* web: không có SW nên không hỏi quyền push */
      if(window.localStorage.getItem(PUSH_ASKED_KEY)) return;
      if(!("Notification" in window) || Notification.permission !== "default") return;
      window.localStorage.setItem(PUSH_ASKED_KEY, "1");
      var pr = Notification.requestPermission();
      if(pr && pr.then) pr.then(function(p){ if(p === "granted") registerPush(); }).catch(function(){});
    }catch(_){}
  }

  window.SKAdminChat = {open: open, close: close, ensurePush: ensurePush, refreshBadge: refreshBadge, startBadge: startBadge};
})();
