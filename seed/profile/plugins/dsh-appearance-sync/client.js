// dsh-appearance-sync: browser half.
//
// Keeps this browser's dsh-ui-appearance settings in step with the deployment's
// shared record. The appearance plugin still owns rendering and its own
// storage; this half only moves state. Local edits are pushed to the host
// (background bytes first, then the settings that reference them); server
// state is adopted into the appearance plugin's own localStorage + IndexedDB
// and the plugin is woken with the same synthetic `storage` event it uses to
// follow a second tab. When the host is unreachable the local settings are
// kept as they are — the UI is never blanked to serve the sync.
//
// The sync is state-driven, not event-driven: every tick compares the local
// settings section with the server record and reconciles in one direction.
// A `storage` event, a local-change poll, and a visibility change only make
// the next tick happen sooner; a tick that finds nothing to do costs one small
// request. That shape is what makes two tabs of one browser, a portal-sent
// wallpaper, a cleared site data, and a harness restart all settle to the same
// answer without special cases.
//
// dsh-container-appearance-sync-v1
window.__ModuleLoader__.load({
  id: 'dsh-appearance-sync',
  factory: () => {
    const STATE_ROUTE = '/api/appearance-sync/state'
    const SETTINGS_ROUTE = '/api/appearance-sync/settings'
    const MEDIA_ROUTE = '/api/appearance-sync/media'

    /**
     * The appearance plugin's storage — the exact seams this plugin writes
     * through, checked against dsh-ui-appearance 0.1.32 (the same points
     * dsh-portal-wallpapers depends on; the repo's test suite asserts them).
     */
    const APPEARANCE_SETTINGS_KEY = 'dsh-ui-appearance.settings'
    const APPEARANCE_DB = 'dsh-ui-appearance'
    const APPEARANCE_DB_VERSION = 2
    const IMAGE_STORE = 'images'
    const VIDEO_STORE = 'videos'

    /** This plugin's own bookkeeping: rebuildable, never the source of truth. */
    const SYNC_STATE_KEY = 'dsh-appearance-sync.state'

    /** A 15 s visible / 60 s hidden pull loop; changes pull the next tick forward. */
    const POLL_VISIBLE_MS = 15000
    const POLL_HIDDEN_MS = 60000
    /** Same-tab edits make no `storage` event, so localStorage is polled. */
    const LOCAL_CHECK_MS = 5000
    /** Slider drags commit continuously; one push follows the last change. */
    const PUSH_DEBOUNCE_MS = 1500
    /** Let the appearance plugin apply first and migrate any legacy data URL. */
    const START_DELAY_MS = 2000
    /** Matches dsh-ui-appearance's own upload cap and the host's ceiling. */
    const MAX_MEDIA_BYTES = 209715200
    /** The host's record-key shape; a key outside it is never fetched or posted. */
    const MEDIA_KEY = /^[A-Za-z0-9_-]{1,64}$/

    /**
     * dsh-ui-appearance 0.1.32's DEFAULT_SETTINGS, copied rather than
     * imported: the seeding guard below must tell "the operator chose this"
     * from "nobody has touched this browser", and a stock browser (including
     * one carrying an older settings shape) must not seed the deployment.
     */
    const DEFAULT_SETTINGS = {
      accent: '',
      background: '',
      panel: '',
      input: '',
      text: '',
      border: '',
      preset: '',
      light: { accent: '', background: '', panel: '', input: '', text: '', border: '', preset: '' },
      dark: { accent: '', background: '', panel: '', input: '', text: '', border: '', preset: '' },
      backgroundImage: '',
      backgroundVideo: '',
      imageDark: false,
      backgroundOpacity: 1,
      backgroundBlur: 0,
      scrim: 0,
      surfaceAlpha: 1,
      sidebarAlpha: 1,
      modalAlpha: 1,
      popoverAlpha: 1,
      inputAlpha: 1,
      codeAlpha: 1,
      sidebarOpaque: true,
      glassBlur: 0,
      emphasisAlpha: 0.22,
    }

    /* -------------------------------------------------------------- *
     * Pure helpers.                                                   *
     * -------------------------------------------------------------- */

    /** A stable stringify: object key order must not decide what "changed". */
    function canonical(value) {
      if (value === null || typeof value !== 'object') {
        const encoded = JSON.stringify(value)
        return encoded === undefined ? 'null' : encoded
      }
      if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
      return `{${Object.keys(value).sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
        .join(',')}}`
    }

    /** The stored settings section, or null when absent, corrupt, or not an object. */
    function parseSettings(raw) {
      if (raw === null) return null
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        return parsed
      } catch (_corrupt) {
        return null
      }
    }

    function readLocalRaw() {
      try {
        const raw = localStorage.getItem(APPEARANCE_SETTINGS_KEY)
        return typeof raw === 'string' ? raw : null
      } catch (_blocked) {
        return null
      }
    }

    /**
     * Fill a settings section's missing fields from the stock defaults, so an
     * older shape compares equal to the defaults it came from. Unknown fields
     * ride through untouched (a newer appearance plugin may add some).
     */
    function fillDefaults(value, defaults) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
      const filled = {}
      for (const key of Object.keys(defaults)) {
        const fallback = defaults[key]
        const present = Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined
        const nestable = fallback !== null && typeof fallback === 'object' && !Array.isArray(fallback)
        if (nestable && present !== null && typeof present === 'object' && !Array.isArray(present)) {
          filled[key] = fillDefaults(present, fallback)
        } else if (present !== undefined) {
          filled[key] = present
        } else {
          filled[key] = fallback
        }
      }
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(filled, key)) filled[key] = value[key]
      }
      return filled
    }

    /** True when this browser's settings differ from stock in any way. */
    function isCustomized(parsed) {
      return parsed !== null && canonical(fillDefaults(parsed, DEFAULT_SETTINGS)) !== canonical(DEFAULT_SETTINGS)
    }

    /**
     * The background records a settings section points at: keys of a shape
     * this plugin may fetch or post. A legacy inline `data:` URL is skipped —
     * the appearance plugin migrates it to a record key on its own, and the
     * next tick picks the key up.
     */
    function mediaReferences(settings) {
      const references = []
      if (settings === null || typeof settings !== 'object') return references
      const pairs = [
        [settings.backgroundImage, IMAGE_STORE],
        [settings.backgroundVideo, VIDEO_STORE],
      ]
      for (const [value, store] of pairs) {
        if (typeof value === 'string' && value !== '' && !value.startsWith('data:') && MEDIA_KEY.test(value)) {
          references.push({ store, key: value })
        }
      }
      return references
    }

    /* -------------------------------------------------------------- *
     * IndexedDB helpers (the appearance plugin's own database).       *
     * -------------------------------------------------------------- */

    function openDb() {
      return new Promise((resolve, reject) => {
        const request = indexedDB.open(APPEARANCE_DB, APPEARANCE_DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          // Match the appearance plugin's own upgrade exactly: create what is
          // missing, never touch what is already there.
          if (!db.objectStoreNames.contains(IMAGE_STORE)) db.createObjectStore(IMAGE_STORE)
          if (!db.objectStoreNames.contains(VIDEO_STORE)) db.createObjectStore(VIDEO_STORE)
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('indexeddb open failed'))
      })
    }

    function withDb(storeName, mode, action) {
      return openDb().then((db) => new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, mode)
        const request = action(transaction.objectStore(storeName))
        let result
        request.onsuccess = () => { result = request.result }
        request.onerror = () => reject(request.error ?? new Error('indexeddb request failed'))
        transaction.oncomplete = () => { db.close(); resolve(result) }
        transaction.onerror = () => reject(transaction.error ?? new Error('indexeddb transaction failed'))
      }))
    }

    function getAppearanceRecord(store, key) {
      return withDb(store, 'readonly', (objectStore) => objectStore.get(key))
    }

    async function hasAppearanceRecord(store, key) {
      try {
        return (await getAppearanceRecord(store, key)) !== undefined
      } catch (_blocked) {
        return false
      }
    }

    /** Write a record in the appearance plugin's own shape ({ data, name }). */
    function putAppearanceRecord(store, key, blob) {
      return withDb(store, 'readwrite',
        (objectStore) => objectStore.put({ data: blob, name: 'synced' }, key))
    }

    /* -------------------------------------------------------------- *
     * This plugin's own bookkeeping.                                  *
     * -------------------------------------------------------------- */

    function readSyncState() {
      try {
        const raw = localStorage.getItem(SYNC_STATE_KEY)
        if (raw === null) return { revision: null }
        const parsed = JSON.parse(raw)
        return { revision: typeof parsed?.revision === 'number' ? parsed.revision : null }
      } catch (_corrupt) {
        return { revision: null }
      }
    }

    function writeSyncState(revision) {
      try {
        localStorage.setItem(SYNC_STATE_KEY, JSON.stringify({ revision }))
      } catch (_quota) {}
    }

    /* -------------------------------------------------------------- *
     * The sync itself.                                                *
     * -------------------------------------------------------------- */

    const inject = []

    function apply(ctx) {
      let stopped = false
      let busy = false
      let loopTimer = 0
      let tickTimer = 0
      let localTimer = 0
      let lastAppliedRevision = readSyncState().revision
      let lastObservedRaw = readLocalRaw()

      /* ----- media movement ----- */

      const uploadMedia = async (store, key) => {
        let record
        try {
          record = await getAppearanceRecord(store, key)
        } catch (_blocked) {
          return false
        }
        const blob = record?.data
        if (blob === null || typeof blob !== 'object' || typeof blob.size !== 'number') return false
        if (blob.size === 0 || blob.size > MAX_MEDIA_BYTES) return false
        try {
          const response = await fetch(`${MEDIA_ROUTE}?key=${encodeURIComponent(key)}`, {
            method: 'POST',
            body: blob,
            cache: 'no-store',
          })
          return response.ok === true
        } catch (_unreachable) {
          return false
        }
      }

      const downloadMedia = async (store, key) => {
        try {
          const response = await fetch(`${MEDIA_ROUTE}?key=${encodeURIComponent(key)}`, { cache: 'no-store' })
          if (response.ok !== true) return false
          const blob = await response.blob()
          if (blob === null || typeof blob.size !== 'number' || blob.size === 0) return false
          await putAppearanceRecord(store, key, blob)
          return true
        } catch (_unreachable) {
          return false
        }
      }

      /** Upload any referenced background this browser holds but the server lacks. */
      const ensureServerMedia = async (settings, state) => {
        for (const reference of mediaReferences(settings)) {
          const listed = Array.isArray(state?.mediaKeys) && state.mediaKeys.includes(reference.key)
          if (listed === true) continue
          if (await hasAppearanceRecord(reference.store, reference.key)) {
            await uploadMedia(reference.store, reference.key)
          }
        }
      }

      /* ----- the two reconciliation directions ----- */

      /**
       * Take the server record: the referenced background bytes into this
       * browser's IndexedDB first, then the settings section verbatim, then
       * the synthetic `storage` event that makes the appearance plugin
       * re-read and re-render. A media this browser cannot get does not block
       * the rest: colors and effects matter more than one picture, and any
       * browser still holding the bytes re-uploads it on its next tick.
       */
      const adopt = async (state) => {
        const settings = state?.settings
        for (const reference of mediaReferences(settings)) {
          if (await hasAppearanceRecord(reference.store, reference.key)) continue
          const listed = Array.isArray(state?.mediaKeys) && state.mediaKeys.includes(reference.key)
          if (listed !== true) continue
          await downloadMedia(reference.store, reference.key)
        }
        try {
          localStorage.setItem(APPEARANCE_SETTINGS_KEY, JSON.stringify(settings))
        } catch (_quota) {
          return
        }
        try {
          window.dispatchEvent(new StorageEvent('storage', { key: APPEARANCE_SETTINGS_KEY }))
        } catch (_unsupported) {}
      }

      /**
       * Post the local section against a base revision. 'stored' on accept;
       * 'merged' when the server holds identical content (another tab or
       * browser got there first); on a genuine conflict the push is retried
       * once against the fresh revision — last-write-wins by arrival — and
       * anything still standing on the server is then adopted. Any other
       * failure leaves the change pending: the next tick sees the same
       * divergence and tries again.
       */
      const postSettings = async (baseRevision, parsed, allowRetry) => {
        const localCanonical = canonical(parsed)
        let response
        try {
          response = await fetch(SETTINGS_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ baseRevision, settings: parsed, clientUpdatedAt: Date.now() }),
            cache: 'no-store',
          })
        } catch (_unreachable) {
          return 'failed'
        }
        if (response.ok === true) {
          const body = await response.json().catch(() => null)
          const revision = typeof body?.revision === 'number' ? body.revision : baseRevision + 1
          lastAppliedRevision = revision
          writeSyncState(revision)
          return 'stored'
        }
        if (response.status !== 409 || allowRetry !== true) return 'failed'
        const body = await response.json().catch(() => null)
        if (body?.ok !== false || body.code !== 'conflict') return 'failed'
        const serverCanonical = body.settings === null || body.settings === undefined
          ? null
          : canonical(body.settings)
        if (serverCanonical === localCanonical) {
          lastAppliedRevision = typeof body.revision === 'number' ? body.revision : lastAppliedRevision
          writeSyncState(lastAppliedRevision)
          return 'merged'
        }
        const retry = await postSettings(
          typeof body.revision === 'number' ? body.revision : baseRevision,
          parsed,
          false,
        )
        if (retry === 'stored') return 'stored'
        await adopt(body)
        lastAppliedRevision = typeof body.revision === 'number' ? body.revision : lastAppliedRevision
        writeSyncState(lastAppliedRevision)
        return 'adopted'
      }

      /**
       * Push the local section: the referenced background bytes the server
       * lacks first (an upload renames into place server-side, so the settings
       * write that follows never references bytes that are not there), then
       * the settings themselves against the revision just read.
       */
      const pushState = async (state, parsed) => {
        await ensureServerMedia(parsed, state)
        await postSettings(typeof state?.revision === 'number' ? state.revision : 0, parsed, true)
      }

      /* ----- one reconciliation pass ----- */

      const syncOnce = async () => {
        let state
        try {
          const response = await fetch(STATE_ROUTE, { cache: 'no-store' })
          if (response.ok !== true) return
          const body = await response.json()
          if (body?.ok !== true) return
          state = body
        } catch (_unreachable) {
          return
        }
        const localRaw = readLocalRaw()
        const localParsed = parseSettings(localRaw)
        const localCanonical = localParsed === null ? null : canonical(localParsed)
        const serverCanonical = state.settings === null || state.settings === undefined
          ? null
          : canonical(state.settings)

        if (serverCanonical === localCanonical) {
          // In step. Record the revision (a harness restart resets nothing
          // here) and sweep any background the server lost.
          if (typeof state.revision === 'number' && state.revision !== lastAppliedRevision) {
            lastAppliedRevision = state.revision
            writeSyncState(lastAppliedRevision)
          }
          if (localParsed !== null) await ensureServerMedia(localParsed, state)
          return
        }

        if (state.settings === null || state.settings === undefined) {
          // The deployment has never been seeded. A stock browser stays
          // quiet; a customized one seeds it — first arrival wins, and the
          // CAS makes a concurrent second seeder adopt instead.
          if (localParsed !== null && isCustomized(localParsed)) await pushState(state, localParsed)
          return
        }

        if (localParsed === null
          || lastAppliedRevision === null
          || (typeof state.revision === 'number' && state.revision > lastAppliedRevision)) {
          // No local section to offer (a fresh browser, a cleared site data,
          // a corrupt one) or the server moved on since this browser last
          // applied: take the server record.
          await adopt(state)
          if (typeof state.revision === 'number') {
            lastAppliedRevision = state.revision
            writeSyncState(lastAppliedRevision)
          }
          return
        }

        // The server has not moved and this browser holds a section the
        // server never saw: push it.
        await pushState(state, localParsed)
      }

      const tick = async () => {
        if (stopped || busy) return
        busy = true
        try {
          await syncOnce()
        } catch (_failed) {
          // Every expected failure — offline, a restarting harness, a 5xx
          // during an update — is silent here on purpose: the next tick
          // retries, and a console full of red is not a sync status.
        } finally {
          busy = false
          lastObservedRaw = readLocalRaw()
        }
      }

      /* ----- triggers ----- */

      const scheduleTick = (delay) => {
        clearTimeout(tickTimer)
        if (stopped) return
        tickTimer = setTimeout(() => void tick(), delay)
      }

      const scheduleLoop = () => {
        clearTimeout(loopTimer)
        if (stopped) return
        const delay = document.visibilityState === 'visible' ? POLL_VISIBLE_MS : POLL_HIDDEN_MS
        loopTimer = setTimeout(() => {
          void tick().finally(() => { if (!stopped) scheduleLoop() })
        }, delay)
      }

      ctx.effect(() => {
        // A change in another tab arrives as a `storage` event; a change in
        // this tab makes no event (the appearance plugin commits silently),
        // so localStorage is polled. Both only pull the next tick forward —
        // debounced, so a slider drag produces one push, not sixty.
        const onStorage = (event) => {
          if (event?.key !== null && event?.key !== APPEARANCE_SETTINGS_KEY) return
          scheduleTick(PUSH_DEBOUNCE_MS)
        }
        window.addEventListener('storage', onStorage)
        localTimer = setInterval(() => {
          if (readLocalRaw() !== lastObservedRaw) scheduleTick(PUSH_DEBOUNCE_MS)
        }, LOCAL_CHECK_MS)
        const onVisible = () => {
          if (document.visibilityState === 'visible') {
            scheduleLoop()
            scheduleTick(0)
          } else {
            scheduleLoop()
          }
        }
        document.addEventListener('visibilitychange', onVisible)
        scheduleLoop()
        tickTimer = setTimeout(() => void tick(), START_DELAY_MS)
        return () => {
          stopped = true
          clearTimeout(loopTimer)
          clearTimeout(tickTimer)
          clearInterval(localTimer)
          window.removeEventListener('storage', onStorage)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, 'appearance-sync: sync loop')
    }

    return { name: 'dsh-appearance-sync', inject, apply }
  },
})