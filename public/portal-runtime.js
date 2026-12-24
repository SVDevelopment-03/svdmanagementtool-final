/* SV Management Portal — API runtime
 * Talks to the PHP/MySQL backend that you deploy on cPanel (see /backend).
 * The API base URL is fixed to API_BASE below.
 *
 * Offline / local mode: when no API base URL is configured (or the server is
 * unreachable) every module keeps working against localStorage, so all CRUD
 * operations in Projects, Pipeline, Marketing, Maintenance, Portfolio, Team,
 * Credentials, Revenue and Commercials persist on the machine.
 */
(function () {
  var TOKEN_KEY = "sv_token";
  var API_BASE = "https://taskmanager.svdigital.ae/api";
  var LOCAL_KEY = "sv_local_user";
  var FILE_PREFIX = "sv_local_file:";

  function base() {
    return API_BASE.replace(/\/+$/, "");
  }
  function token() {
    return localStorage.getItem(TOKEN_KEY) || "";
  }
  function localUser() {
    try {
      return JSON.parse(localStorage.getItem(LOCAL_KEY) || "null");
    } catch (e) {
      return null;
    }
  }
  function isRemote() {
    return !!base() && !localUser();
  }

  async function request(path, options) {
    options = options || {};
    if (!base()) throw new Error("No API base URL configured");
    var headers = options.headers || {};
    if (!(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
    if (token()) {
      headers["Authorization"] = "Bearer " + token();
      // LiteSpeed/cPanel can strip Authorization; this custom header always reaches PHP.
      headers["X-Auth-Token"] = token();
    }
    var res = await fetch(base() + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body,
    });
    var text = await res.text();
    var data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch (e) {
      throw new Error("Invalid response from API (" + res.status + ")");
    }
    if (!res.ok) {
      var err = new Error(data.error || "Request failed (" + res.status + ")");
      err.status = res.status;
      if (res.status === 401 && token()) {
        // The server-side session expired. Tell the UI so it can ask the user to
        // sign in again instead of silently working against a stale local copy.
        SESSION_EXPIRED = true;
        try {
          window.dispatchEvent(new CustomEvent("sv:session-expired"));
        } catch (e) {}
      }
      throw err;
    }
    SESSION_EXPIRED = false;
    return data;
  }

  /* ---------- Sync bookkeeping ----------
     cache:<key>  what this browser currently shows (may contain unsynced edits)
     base:<key>   the last copy this browser saw on the server
     sv_dirty     keys whose local edits have not reached the server yet
     When saving, the server copy is re-read and, if someone else changed it since
     base:<key>, the two edits are merged item-by-item instead of overwriting. */
  var SESSION_EXPIRED = false;
  var DIRTY_KEY = "sv_dirty";

  function dirtyKeys() {
    try {
      var list = JSON.parse(localStorage.getItem(DIRTY_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }
  function isDirty(key) {
    return dirtyKeys().indexOf(key) !== -1;
  }
  function markDirty(key, on) {
    var list = dirtyKeys().filter(function (k) {
      return k !== key;
    });
    if (on) list.push(key);
    localStorage.setItem(DIRTY_KEY, JSON.stringify(list));
  }
  function setSynced(key, value) {
    localStorage.setItem("cache:" + key, value);
    localStorage.setItem("base:" + key, value);
    markDirty(key, false);
  }

  function parseJson(s) {
    if (s === null || s === undefined) return undefined;
    try {
      return JSON.parse(s);
    } catch (e) {
      return undefined;
    }
  }
  function itemId(item) {
    if (item && typeof item === "object") {
      if (item.id !== undefined && item.id !== null && item.id !== "") return "id:" + item.id;
      if (item.project) return "project:" + item.project; // commercials rows have no id
    }
    return "json:" + JSON.stringify(item);
  }
  function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  // Three-way merge of the local edit and the server copy, using the copy both
  // started from (base). Local changes win per item; items added or changed by
  // others are kept; deletions on either side are honoured.
  function mergeValues(baseStr, localStr, remoteStr) {
    var remote = parseJson(remoteStr);
    var local = parseJson(localStr);
    if (remote === undefined) return localStr;
    if (local === undefined) return remoteStr;
    var b = parseJson(baseStr);

    if (Array.isArray(local) && Array.isArray(remote)) {
      var baseMap = {};
      (Array.isArray(b) ? b : []).forEach(function (it) {
        baseMap[itemId(it)] = it;
      });
      var remoteMap = {};
      remote.forEach(function (it) {
        remoteMap[itemId(it)] = it;
      });
      var seen = {};
      var out = [];
      local.forEach(function (it) {
        var id = itemId(it);
        seen[id] = true;
        var inBase = Object.prototype.hasOwnProperty.call(baseMap, id);
        var inRemote = Object.prototype.hasOwnProperty.call(remoteMap, id);
        var changedHere = !inBase || !same(baseMap[id], it);
        if (inRemote) out.push(changedHere ? it : remoteMap[id]);
        else if (changedHere) out.push(it); // new here, or edited here after someone deleted it
        // else: deleted on the server and untouched here -> stays deleted
      });
      remote.forEach(function (it) {
        var id = itemId(it);
        if (seen[id]) return;
        var inBase = Object.prototype.hasOwnProperty.call(baseMap, id);
        if (!inBase) out.push(it); // added by someone else
        else if (!same(baseMap[id], it)) out.push(it); // deleted here but edited elsewhere: keep
        // else: deleted here -> stays deleted
      });
      return JSON.stringify(out);
    }

    if (local && remote && typeof local === "object" && typeof remote === "object" &&
        !Array.isArray(local) && !Array.isArray(remote)) {
      var bo = b && typeof b === "object" && !Array.isArray(b) ? b : {};
      var res = {};
      Object.keys(remote).forEach(function (k) {
        res[k] = remote[k];
      });
      Object.keys(local).forEach(function (k) {
        if (!(k in bo) || !same(bo[k], local[k])) res[k] = local[k];
      });
      Object.keys(bo).forEach(function (k) {
        if (!(k in local) && (k in remote) && same(bo[k], remote[k])) delete res[k];
      });
      return JSON.stringify(res);
    }

    return localStr; // plain values (e.g. theme): last write wins
  }

  async function readRemote(key, shared) {
    var data = await request(
      "/store.php?key=" + encodeURIComponent(key) + "&shared=" + (shared ? 1 : 0),
    );
    return data.value === undefined ? null : data.value;
  }
  async function writeRemote(key, value, shared) {
    return request("/store.php", {
      method: "POST",
      body: JSON.stringify({ key: key, value: value, shared: !!shared }),
    });
  }

  // Merges this browser's unsynced copy of `key` into the server copy and saves it.
  // Returns the value now stored on the server.
  async function pushMerged(key, shared, remote) {
    var local = localStorage.getItem("cache:" + key);
    if (local === null) return remote;
    var merged =
      remote === null ? local : mergeValues(localStorage.getItem("base:" + key), local, remote);
    if (merged !== remote) await writeRemote(key, merged, shared);
    setSynced(key, merged);
    return merged;
  }

  // The server refused the data itself (no permission, invalid, too large):
  // retrying will never work, so drop the local edit and take the server copy.
  function isPermanentRejection(e) {
    return !!(e && (e.status === 403 || e.status === 413 || e.status === 422 || e.status === 400));
  }
  function discardLocal(key, remote) {
    if (remote === null || remote === undefined) {
      var b = localStorage.getItem("base:" + key);
      if (b !== null) localStorage.setItem("cache:" + key, b);
      else localStorage.removeItem("cache:" + key);
      markDirty(key, false);
      return b;
    }
    setSynced(key, remote);
    return remote;
  }
  async function pushMergedOrDiscard(key, shared, remote) {
    try {
      return await pushMerged(key, shared, remote);
    } catch (e) {
      if (isPermanentRejection(e)) return discardLocal(key, remote);
      throw e;
    }
  }

  // One save at a time per key, so a quick second edit cannot race the first.
  var queues = {};
  function serial(key, fn) {
    var prev = queues[key] || Promise.resolve();
    var next = prev.then(fn, fn);
    queues[key] = next.catch(function () {});
    return next;
  }

  function uid(prefix) {
    return prefix + "-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  function readLocalActivityLog() {
    try {
      var raw = localStorage.getItem("sv_activity_log") || "[]";
      var items = JSON.parse(raw);
      return Array.isArray(items) ? items : [];
    } catch (e) {
      return [];
    }
  }

  function writeLocalActivityLog(items) {
    localStorage.setItem("sv_activity_log", JSON.stringify((items || []).slice(0, 500)));
  }

  function appendLocalActivity(action, target, detail) {
    var user = window.SV_USER || localUser() || { name: "System" };
    var item = {
      id: uid("log"),
      created_at: new Date().toISOString(),
      user_name: user.name || "System",
      action: action || "save",
      target: target || "portal",
      detail: detail || "",
      isLocal: true,
    };
    var list = readLocalActivityLog();
    list.unshift(item);
    writeLocalActivityLog(list);
    return item;
  }

  // Shared, org-wide module keys stored in MySQL (app_store.user_id IS NULL).
  var MODULE_KEYS = [
    "svops:team",
    "svops:projects",
    "svops:commercials",
    "svops:revenue",
    "svops:revenueTargets",
    "svops:pipeline",
    "svops:portfolio",
    "svops:marketing",
    "svops:maintenance",
    "svops:credentials",
  ];


  var SVApi = {
    getBase: function () {
      return base();
    },
    isAuthed: function () {
      return !!token() || !!localUser();
    },
    isLocal: function () {
      return !!localUser();
    },
    loginLocal: function (name) {
      var user = {
        id: 0,
        name: name || "Local Admin",
        email: "local@offline",
        role: "admin",
      };
      localStorage.setItem(LOCAL_KEY, JSON.stringify(user));
      window.SV_USER = user;
      return user;
    },
    // Checks the API base URL + MySQL connection without signing in.
    health: async function (url) {
      var target = (url || base()).replace(/\/+$/, "");
      if (!target) throw new Error("Enter an API base URL first");
      var res = await fetch(target + "/health.php", { headers: { Accept: "application/json" } });
      var data;
      try {
        data = await res.json();
      } catch (e) {
        throw new Error("That URL did not return the portal API (HTTP " + res.status + ")");
      }
      if (!data.ok) throw new Error(data.error || "API reachable but not ready");
      return data;
    },
    login: async function (email, password) {
      localStorage.removeItem(LOCAL_KEY);
      var data = await request("/auth.php?action=login", {
        method: "POST",
        body: JSON.stringify({ email: email, password: password }),
      });
      localStorage.setItem(TOKEN_KEY, data.token);
      window.SV_USER = data.user;
      try {
        await SVApi.recordActivity('login', 'auth', 'Signed in as ' + (data.user && data.user.email ? data.user.email : 'user'));
      } catch (e) {}
      try {
        await SVApi.syncLocalToRemote();
      } catch (e) {
        /* non-fatal: the portal still loads from the server */
      }
      return data.user;
    },
    // Runs after sign-in. Edits made while the session was expired or the server
    // was unreachable are merged into the server copy (never thrown away); keys
    // with no local edits simply take the server copy.
    syncLocalToRemote: async function () {
      if (!isRemote()) return { ok: true, skipped: true };
      var keys = MODULE_KEYS.slice();
      var data = await request(
        "/store.php?shared=1&keys=" + encodeURIComponent(keys.join(",")),
      );
      var values = data.values || {};
      var pushed = 0;
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (!Object.prototype.hasOwnProperty.call(values, key)) {
          markDirty(key, false); // this user has no access to the module
          continue;
        }
        var remote = values[key] === undefined ? null : values[key];
        var local = localStorage.getItem("cache:" + key);
        if (local !== null && (isDirty(key) || remote === null)) {
          var stored = await pushMergedOrDiscard(key, true, remote);
          if (stored !== remote) pushed++;
        } else if (remote !== null) {
          setSynced(key, remote);
        }
      }
      return { ok: true, pushed: pushed };
    },
    hasUnsyncedChanges: function () {
      return dirtyKeys().length > 0;
    },
    isSessionExpired: function () {
      return SESSION_EXPIRED;
    },

    me: async function () {
      var lu = localUser();
      if (lu) {
        window.SV_USER = lu;
        return lu;
      }
      var data = await request("/auth.php?action=me");
      window.SV_USER = data.user;
      return data.user;
    },
    logout: function () {
      if (isRemote() && token()) {
        try {
          fetch(base() + "/auth.php?action=logout", {
            method: "POST",
            headers: { Authorization: "Bearer " + token(), "X-Auth-Token": token() },
            keepalive: true,
          });
        } catch (e) {}
      }
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(LOCAL_KEY);
      window.SV_USER = null;
    },
    changePassword: async function (current, next) {
      var res = await request("/auth.php?action=password", {
        method: "POST",
        body: JSON.stringify({ current_password: current, new_password: next }),
      });
      try {
        await SVApi.recordActivity('password_change', 'auth', 'Changed password for ' + (window.SV_USER && window.SV_USER.email ? window.SV_USER.email : 'current user'));
      } catch (e) {}
      return res;
    },
    listUsers: function () {
      return request("/users.php");
    },
    createUser: function (payload) {
      return request("/users.php", { method: "POST", body: JSON.stringify(payload) });
    },
    updateUser: function (id, payload) {
      return request("/users.php?id=" + encodeURIComponent(id), {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },
    deleteUser: function (id) {
      return request("/users.php?id=" + encodeURIComponent(id), { method: "DELETE" });
    },
    listFiles: function (projectId) {
      return request("/upload.php" + (projectId ? "?project_id=" + encodeURIComponent(projectId) : ""));
    },
    // Generic REST access to module records (backend/api.php).
    records: {
      list: function (module, q) {
        return request("/api.php?module=" + module + (q ? "&q=" + encodeURIComponent(q) : ""));
      },
      get: function (module, id) {
        return request("/api.php?module=" + module + "&id=" + encodeURIComponent(id));
      },
      create: function (module, rec) {
        return request("/api.php?module=" + module, { method: "POST", body: JSON.stringify(rec) });
      },
      update: function (module, id, patch) {
        return request("/api.php?module=" + module + "&id=" + encodeURIComponent(id), {
          method: "PUT",
          body: JSON.stringify(patch),
        });
      },
      remove: function (module, id) {
        return request("/api.php?module=" + module + "&id=" + encodeURIComponent(id), { method: "DELETE" });
      },
      summary: function () {
        return request("/api.php");
      },
    },
    recordActivity: async function (action, target, detail) {
      try {
        if (isRemote()) {
          await request("/activity.php", {
            method: "POST",
            body: JSON.stringify({ action: action || "save", target: target || "portal", detail: detail || "" }),
          });
          return true;
        }
      } catch (e) {
        // Fall back to local logging when the server is unavailable.
      }
      appendLocalActivity(action, target, detail);
      return true;
    },
    activity: async function (limit) {
      var items = readLocalActivityLog();
      try {
        if (isRemote()) {
          var data = await request("/activity.php?limit=" + (limit || 200));
          var remote = Array.isArray(data.items) ? data.items : [];
          var merged = remote.concat(items)
            .sort(function (a, b) {
              return new Date(b.created_at || b.createdAt || 0) - new Date(a.created_at || a.createdAt || 0);
            })
            .slice(0, limit || 200);
          return { items: merged };
        }
      } catch (e) {}
      return { items: items.slice(0, limit || 200) };
    },
    backupExport: function () {
      return request("/backup.php");
    },
    backupImport: function (payload) {
      return request("/backup.php", { method: "POST", body: JSON.stringify(payload) });
    },
    upload: async function (file, projectId) {
      if (isRemote()) {
        var fd = new FormData();
        fd.append("file", file);
        fd.append("project_id", projectId || "");
        try {
          var data = await request("/upload.php", { method: "POST", body: fd });
          return data.file;
        } catch (e) {
          /* fall through to local storage of the file */
        }
      }
      var dataUrl = await new Promise(function (resolve, reject) {
        var r = new FileReader();
        r.onload = function () {
          resolve(String(r.result));
        };
        r.onerror = function () {
          reject(new Error("Could not read file"));
        };
        r.readAsDataURL(file);
      });
      var meta = {
        id: uid("file"),
        original_name: file.name,
        mime_type: file.type || "application/octet-stream",
        size_bytes: file.size,
        project_id: projectId || null,
        local: true,
      };
      try {
        localStorage.setItem(FILE_PREFIX + meta.id, dataUrl);
      } catch (e) {
        throw new Error("File too large for local storage — configure the API base URL.");
      }
      meta.url = FILE_PREFIX + meta.id;
      return meta;
    },
    fileUrl: function (meta) {
      if (!meta) return "#";
      if (meta.local) return localStorage.getItem(FILE_PREFIX + meta.id) || "#";
      return (
        base() +
        "/upload.php?id=" +
        encodeURIComponent(meta.id) +
        "&download=1&token=" +
        encodeURIComponent(token())
      );
    },
    deleteFile: async function (id) {
      if (localStorage.getItem(FILE_PREFIX + id) !== null) {
        localStorage.removeItem(FILE_PREFIX + id);
        return { ok: true };
      }
      if (!isRemote()) return { ok: true };
      return request("/upload.php?id=" + encodeURIComponent(id), { method: "DELETE" });
    },
  };

  /* Storage shim consumed by the portal engine (window.storage.get/set).
     Mirrors to localStorage so modules keep working offline, but never lets an
     old or offline copy overwrite newer data on the server. */
  var storage = {
    get: async function (key, shared) {
      var cacheKey = "cache:" + key;
      if (isRemote()) {
        try {
          return await serial(key, async function () {
            var remote = await readRemote(key, shared);
            if (isDirty(key) && localStorage.getItem(cacheKey) !== null) {
              // Unsynced edits from earlier: merge them in now.
              var stored = await pushMergedOrDiscard(key, shared, remote);
              return stored === null ? null : { value: stored, merged: true };
            }
            if (remote === null) return null;
            setSynced(key, remote);
            return { value: remote };
          });
        } catch (e) {
          if (localStorage.getItem(cacheKey) === null) {
            // No server copy and nothing cached: report an error rather than
            // "empty", so the engine never seeds sample data over real data.
            throw e;
          }
          /* offline / expired — fall back to the local cache below */
        }
      }
      var local = localStorage.getItem(cacheKey);
      return local === null ? null : { value: local, stale: isRemote() };
    },
    set: async function (key, value, shared) {
      localStorage.setItem("cache:" + key, value);
      if (!isRemote()) return { ok: true, local: true };
      markDirty(key, true);
      try {
        return await serial(key, async function () {
          var remote = await readRemote(key, shared);
          var base = localStorage.getItem("base:" + key);
          var latest = localStorage.getItem("cache:" + key);
          var toSave =
            remote === null || remote === base ? latest : mergeValues(base, latest, remote);
          var res = await writeRemote(key, toSave, shared);
          setSynced(key, toSave);
          var out = { ok: true, updated_at: res && res.updated_at };
          if (toSave !== value) out.merged = toSave; // engine should refresh its copy
          return out;
        });
      } catch (e) {
        if (isPermanentRejection(e)) {
          // e.g. a member editing an admin-only module: the server will never
          // accept it, so don't keep it as "unsynced".
          var kept = discardLocal(key, null);
          return { ok: false, rejected: true, error: (e && e.message) || "Save rejected", merged: kept };
        }
        return {
          ok: false,
          local: true,
          expired: !!(e && e.status === 401),
          error: (e && e.message) || "Save failed",
        };
      }
    },
  };

  // One-time upgrade for browsers that used the old runtime: a cached copy with no
  // known server base may hold edits that never reached the server (they were
  // saved while the session was expired). Mark it unsynced so it gets merged in
  // on the next load or sign-in instead of being overwritten.
  MODULE_KEYS.forEach(function (key) {
    if (
      localStorage.getItem("cache:" + key) !== null &&
      localStorage.getItem("base:" + key) === null
    ) {
      markDirty(key, true);
    }
  });

  window.SVApi = SVApi;
  window.storage = storage;
})();
