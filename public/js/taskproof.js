(function () {
  function placeAddProofMenu(menu, trigger) {
    const rect = trigger.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.margin = '0';
    menu.style.inset = 'auto';
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    let top = rect.bottom;
    let left = rect.left;
    if (top + height > window.innerHeight) top = Math.max(8, rect.top - height);
    if (left + width > window.innerWidth) left = Math.max(8, window.innerWidth - width - 8);
    menu.style.top = top + 'px';
    menu.style.left = left + 'px';
  }

  window.initAddProofMenus = function initAddProofMenus() {
    const invokers = Object.hasOwn(HTMLButtonElement.prototype, 'commandForElement');
    const anchorPos = window.CSS && CSS.supports('position-area', 'block-end');
    const implicitAnchor = typeof ToggleEvent !== 'undefined' && Object.hasOwn(ToggleEvent.prototype, 'source');
    const enterOnOpen = new WeakSet();
    let pointerTrigger = null;

    document.addEventListener('pointerdown', (event) => {
      const trigger = event.target.closest && event.target.closest('.add-proof-trigger');
      pointerTrigger = trigger || null;
    }, true);

    document.addEventListener('keydown', (event) => {
      pointerTrigger = null;
      const trigger = event.target.closest && event.target.closest('.add-proof-trigger');
      if (trigger && event.key === 'ArrowDown' && !trigger.disabled) {
        event.preventDefault();
        const menu = document.getElementById(trigger.getAttribute('commandfor') || '');
        if (menu) enterOnOpen.add(menu);
        trigger.click();
        return;
      }
      const menu = event.target.closest && event.target.closest('.add-proof-menu');
      if (!menu || (event.key !== 'Home' && event.key !== 'End')) return;
      const items = Array.from(menu.querySelectorAll('button:not([disabled])'));
      if (!items.length) return;
      event.preventDefault();
      (event.key === 'Home' ? items[0] : items[items.length - 1]).focus();
    }, true);

    document.addEventListener('click', (event) => {
      const trigger = event.target.closest && event.target.closest('.add-proof-trigger');
      if (!trigger || invokers || trigger.disabled) return;
      const menu = document.getElementById(trigger.getAttribute('commandfor') || '');
      if (!menu || !menu.showPopover) return;
      event.preventDefault();
      if (menu.matches(':popover-open')) menu.hidePopover();
      else menu.showPopover();
    });

    document.addEventListener('toggle', (event) => {
      const menu = event.target;
      if (!menu || !menu.classList || !menu.classList.contains('add-proof-menu')) return;
      const trigger = menu.id
        ? document.querySelector('.add-proof-trigger[commandfor="' + CSS.escape(menu.id) + '"]')
        : null;
      const open = event.newState === 'open';
      if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) return;
      if (!anchorPos && trigger) placeAddProofMenu(menu, trigger);
      else if (anchorPos && !implicitAnchor && trigger) {
        const name = '--' + trigger.id;
        trigger.style.anchorName = name;
        menu.style.positionAnchor = name;
      }
      const keyboard = enterOnOpen.has(menu) || pointerTrigger !== trigger;
      enterOnOpen.delete(menu);
      if (keyboard) {
        const first = menu.querySelector('button:not([disabled])');
        if (first) first.focus();
      } else if (trigger) {
        trigger.focus();
      }
      pointerTrigger = null;
    }, true);

    document.addEventListener('pointermove', (event) => {
      const item = event.target.closest && event.target.closest('.add-proof-menu button');
      if (!item) return;
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit !== item && !(item.contains && item.contains(hit))) return;
      if (document.activeElement !== item) item.focus();
    });
  };

  window.createTaskproofSlice = function createTaskproofSlice() {
    return {
      loadingTaskproof: false,
      savingTaskproof: false,
      savingGeminiModel: false,
      wakingWorker: false,
      taskproofEngine: 'hybrid',
      taskproofEngineNotice: '',
      switchingEngine: false,
      taskproofSettings: {
        official_bot_uid: '',
        zca_own_uid: '',
        admin_zca_uid: '',
        admin_official_chat_id: '',
        gemini_model: 'gemini-3.5-flash-lite',
        default_required_count: 12,
        default_deadline_offset_ms: 3600000,
        max_mentions_per_message: 8,
        max_reminder_text_len: 1500,
        max_auto_reminders: 3,
        reminder_interval_ms: 3600000,
        task_stale_after_ms: 604800000,
        link_pending_ms: 120000,
        qr_login_timeout_ms: 90000,
      },
      taskproofExcludeText: '',
      taskproofMembers: [],
      taskproofMemberQuery: '',
      taskproofExcludeBusy: '',
      loadingTaskproofMembers: false,
      taskproofMaps: [],
      taskproofTasks: [],
      taskproofExpanded: {},
      taskproofProgress: {},
      taskproofProgressLoading: {},
      taskproofProgressError: {},
      taskproofProgressFilter: {},
      sampleImageVersion: {},
      proofImageVersion: {},
      imageReplaceBusy: '',
      adminProofBusy: '',
      newGroupMap: { official_chat_id: '', zca_group_id: '', display_name: '' },

      minutesOf(ms) {
        const n = Number(ms);
        return Number.isFinite(n) ? Math.round(n / 60000) : 0;
      },

      minutesToMs(value) {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 60000) : 0;
      },

      daysOf(ms) {
        const n = Number(ms);
        return Number.isFinite(n) ? Math.round(n / 86400000) : 0;
      },

      daysToMs(value) {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 86400000) : 0;
      },

      secondsOf(ms) {
        const n = Number(ms);
        return Number.isFinite(n) ? Math.round(n / 1000) : 0;
      },

      secondsToMs(value) {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
      },

      taskStatusLabel(status) {
        const names = {
          collecting: 'Đang thu',
          overdue: 'Quá hạn',
          completed: 'Đã đóng',
          cancelled: 'Đã hủy',
        };
        return names[status] || status || '—';
      },

      taskActionsLabel(raw) {
        const labels = { like: 'Like', cmt: 'Bình luận', share: 'Chia sẻ' };
        try {
          const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(arr) && arr.length > 0) {
            return arr.map((item) => labels[item] || item).join(' · ');
          }
        } catch {}
        return 'Like';
      },

      taskPostTypeLabel(postType) {
        return postType === 'video' ? 'Video' : 'Ảnh';
      },

      actionShortLabel(action) {
        const labels = { like: 'Like', cmt: 'Bình luận', share: 'Chia sẻ' };
        return labels[action] || action;
      },

      proofUrl(shortCode, submissionId) {
        const version = (this.proofImageVersion && this.proofImageVersion[submissionId]) || 0;
        const base = '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/proofs/' + encodeURIComponent(submissionId);
        return version ? base + '?v=' + version : base;
      },

      sampleUrl(shortCode) {
        const version = (this.sampleImageVersion && this.sampleImageVersion[shortCode]) || 0;
        return '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/sample?v=' + version;
      },

      imageFileFromClipboard(data) {
        if (!data) return null;
        const files = data.files ? Array.from(data.files) : [];
        for (const file of files) {
          if (this.acceptedImageFile(file)) return file;
        }
        const items = data.items ? Array.from(data.items) : [];
        for (const item of items) {
          if (item.kind !== 'file') continue;
          const file = item.getAsFile && item.getAsFile();
          if (file && this.acceptedImageFile(file)) return file;
        }
        return null;
      },

      acceptedImageFile(file) {
        const type = String((file && file.type) || '').toLowerCase();
        if (!type) return true;
        return type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png' || type === 'image/webp';
      },

      async readClipboardImage() {
        if (!navigator.clipboard || !navigator.clipboard.read) return null;
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const type = (item.types || []).find((name) => this.acceptedImageFile({ type: name }));
            if (!type) continue;
            const blob = await item.getType(type);
            const ext = type === 'image/png' ? 'png' : (type === 'image/webp' ? 'webp' : 'jpg');
            return new File([blob], 'paste.' + ext, { type: type === 'image/jpg' ? 'image/jpeg' : type });
          }
        } catch {
          return null;
        }
        return null;
      },

      async imageFileToBase64(file) {
        if (!file) throw new Error('Chưa có ảnh.');
        if (!this.acceptedImageFile(file)) throw new Error('Chỉ nhận JPEG, PNG hoặc WebP.');
        const bitmap = await createImageBitmap(file);
        try {
          const maxSide = 1280;
          const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
          const width = Math.max(1, Math.round(bitmap.width * scale));
          const height = Math.max(1, Math.round(bitmap.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Trình duyệt không vẽ được ảnh.');
          ctx.drawImage(bitmap, 0, 0, width, height);
          const blob = await new Promise((resolve, reject) => {
            canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('Không nén được ảnh.'))), 'image/jpeg', 0.82);
          });
          if (blob.size > 1400000) throw new Error('Ảnh còn quá lớn sau khi thu nhỏ.');
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let binary = '';
          const chunk = 8192;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
          }
          return btoa(binary);
        } finally {
          if (bitmap.close) bitmap.close();
        }
      },

      guardPasteZoneInput(event) {
        const kind = event.inputType || '';
        if (kind === 'insertFromPaste' || kind === 'insertFromDrop') return;
        event.preventDefault();
      },

      guardPasteZoneKey(event) {
        const key = String(event.key || '').toLowerCase();
        if ((event.ctrlKey || event.metaKey) && (key === 'v' || key === 'insert')) return;
        if (key === 'tab') return;
        event.preventDefault();
      },

      async onTaskImageFile(event, target) {
        const input = event.target;
        const file = input.files && input.files[0];
        input.value = '';
        if (!file) return;
        await this.replaceTaskImage(target, file);
      },

      async onImagePaste(event, target) {
        const file = this.imageFileFromClipboard(event.clipboardData);
        event.preventDefault();
        if (!file) {
          this.showToast('Chỉ dán được ảnh JPEG, PNG hoặc WebP.', 'error');
          return;
        }
        await this.replaceTaskImage(target, file);
      },

      async onImageDrop(event, target) {
        const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
        if (!file || !this.acceptedImageFile(file)) {
          this.showToast('Chỉ thả được ảnh JPEG, PNG hoặc WebP.', 'error');
          return;
        }
        await this.replaceTaskImage(target, file);
      },

      async pasteReplacement(target, event) {
        const file = await this.readClipboardImage();
        if (file) {
          await this.replaceTaskImage(target, file);
          return;
        }
        const card = event && event.currentTarget && event.currentTarget.closest('[data-image-card]');
        const zone = card && card.querySelector('.paste-zone');
        if (zone && zone.focus) zone.focus();
        this.showToast('Bấm vào khung ảnh rồi dán (Ctrl+V hoặc giữ để dán).');
      },

      async replaceTaskImage(target, file) {
        if (!target || this.imageReplaceBusy) return;
        const shortCode = target.shortCode;
        const isSample = target.kind === 'sample';
        let encoded;
        try {
          encoded = await this.imageFileToBase64(file);
        } catch (e) {
          this.showToast(e.message || 'Không đọc được ảnh', 'error');
          return;
        }
        const label = isSample ? ('ảnh mẫu của ' + shortCode) : ('ảnh đã thu của ' + (target.name || 'thành viên'));
        const note = isSample
          ? ' Các ảnh nộp sau sẽ đối chiếu với ảnh mới. Like, bình luận và chia sẻ đã tính không đổi.'
          : ' Like, bình luận và chia sẻ của ảnh này giữ nguyên.';
        if (!confirm('Đổi ' + label + '?' + note)) return;
        const busyKey = isSample ? ('sample:' + shortCode) : ('proof:' + target.submissionId);
        this.imageReplaceBusy = busyKey;
        try {
          const url = isSample
            ? '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/sample'
            : '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/proofs/' + encodeURIComponent(target.submissionId) + '/image';
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: encoded }),
          });
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.showToast(data.error || 'Không đổi được ảnh', 'error');
            return;
          }
          const stamp = Date.now();
          if (isSample) {
            this.sampleImageVersion = { ...this.sampleImageVersion, [shortCode]: stamp };
          } else {
            this.proofImageVersion = { ...this.proofImageVersion, [target.submissionId]: stamp };
          }
          this.taskproofProgress = { ...this.taskproofProgress, [shortCode]: data };
          let toast = isSample ? 'Đã đổi ảnh mẫu.' : 'Đã đổi ảnh đã thu.';
          if (isSample && data.cache_cleared === false) {
            toast += ' Tài khoản phụ chưa xóa ảnh mẫu cũ trong bộ nhớ. Hãy đánh thức nếu đối chiếu vẫn sai.';
          }
          this.showToast(toast);
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.imageReplaceBusy = '';
        }
      },

      addProofIds(shortCode, userId) {
        const slug = String(shortCode + '-' + userId).replace(/[^A-Za-z0-9_-]/g, '');
        return {
          trigger: 'add-proof-trigger-' + slug,
          menu: 'add-proof-menu-' + slug,
          file: 'add-proof-file-' + slug,
        };
      },

      pickAdminProof(shortCode, member) {
        const input = document.getElementById(this.addProofIds(shortCode, member.user_id).file);
        if (input && !input.disabled) input.click();
      },

      async onAdminProofFiles(event, shortCode, member) {
        const input = event.target;
        const files = input.files ? Array.from(input.files) : [];
        input.value = '';
        const menu = document.getElementById(this.addProofIds(shortCode, member.user_id).menu);
        if (menu && menu.hidePopover) menu.hidePopover();
        await this.addAdminProofs(shortCode, member, files);
      },

      async pasteAdminProof(shortCode, member) {
        const file = await this.readClipboardImage();
        const menu = document.getElementById(this.addProofIds(shortCode, member.user_id).menu);
        if (menu && menu.hidePopover) menu.hidePopover();
        if (!file) {
          this.showToast('Chưa có ảnh trong bộ nhớ. Hãy sao chép một ảnh rồi chọn Dán ảnh.', 'error');
          return;
        }
        await this.addAdminProofs(shortCode, member, [file]);
      },

      async onAdminProofPaste(event, shortCode, member) {
        const file = this.imageFileFromClipboard(event.clipboardData);
        event.preventDefault();
        const menu = event.currentTarget;
        if (menu && menu.hidePopover) menu.hidePopover();
        if (!file) {
          this.showToast('Chỉ dán được ảnh JPEG, PNG hoặc WebP.', 'error');
          return;
        }
        await this.addAdminProofs(shortCode, member, [file]);
      },

      async addAdminProofs(shortCode, member, files) {
        const list = (files || []).filter(Boolean);
        if (!list.length || !member || this.adminProofBusy) return;
        const busyKey = shortCode + ':' + member.user_id;
        this.adminProofBusy = busyKey;
        let kept = 0;
        let lastError = '';
        try {
          for (const file of list) {
            let encoded;
            try {
              encoded = await this.imageFileToBase64(file);
            } catch (e) {
              lastError = e.message || 'Không đọc được ảnh';
              continue;
            }
            const res = await fetch(
              '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/members/' + encodeURIComponent(member.user_id) + '/proofs',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ image: encoded, display_name: member.display_name || '' }),
              }
            );
            const data = await this.readApiJson(res);
            if (!data.success) {
              lastError = data.error || 'Không thêm được ảnh';
              continue;
            }
            kept += 1;
            this.taskproofProgress = { ...this.taskproofProgress, [shortCode]: data };
            const updatedMember = Array.isArray(data.members)
              ? data.members.find((row) => row.user_id === member.user_id)
              : null;
            if (data.closed === true || (updatedMember && updatedMember.status === 'done')) {
              break;
            }
          }
        } catch {
          lastError = 'Tài khoản phụ chưa chấm được ảnh.';
        } finally {
          this.adminProofBusy = '';
        }
        if (kept > 0) await this.fetchTaskproofData();
        if (kept && lastError) this.showToast('Đã thêm ' + kept + ' ảnh. ' + lastError, 'error');
        else if (kept === 1) this.showToast('Đã thêm 1 ảnh. Gemini đã chấm.');
        else if (kept > 1) this.showToast('Đã thêm ' + kept + ' ảnh. Gemini đã chấm.');
        else this.showToast(lastError || 'Không thêm được ảnh', 'error');
      },

      async dismissProof(shortCode, proof, name) {
        const parts = [];
        if (proof && proof.detected_like) parts.push(this.actionShortLabel('like'));
        if (proof && proof.detected_cmt) parts.push(this.actionShortLabel('cmt'));
        if (proof && proof.detected_share) parts.push(this.actionShortLabel('share'));
        const label = parts.length ? parts.join(', ') : 'Ảnh này';
        if (!confirm('Bỏ ảnh của ' + name + '? ' + label + ' trên ảnh này sẽ không còn được tính.')) return;
        try {
          const res = await fetch(
            '/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/proofs/' + encodeURIComponent(proof.id) + '/undo',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'drop' }),
            }
          );
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.showToast(data.error || 'Không bỏ được ảnh', 'error');
            return;
          }
          this.taskproofProgress = { ...this.taskproofProgress, [shortCode]: data };
          this.showToast('Đã bỏ ảnh. ' + label + ' trên ảnh này không còn được tính.');
          await this.fetchTaskproofData();
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      taskStatusBadgeClass(status) {
        const map = {
          collecting: 'bg-sky-400/15 text-sky-300 border-sky-400/30',
          overdue: 'bg-amber-400/15 text-amber-300 border-amber-400/30',
          completed: 'bg-emerald-400/15 text-emerald-300 border-emerald-400/30',
          cancelled: 'bg-rose-400/15 text-rose-300 border-rose-400/30',
        };
        return map[status] || 'bg-white/10 text-zinc-300 border-white/15';
      },

      orderedTaskproofTasks() {
        const tasks = Array.isArray(this.taskproofTasks) ? this.taskproofTasks : [];
        const isOpen = (s) => s === 'collecting' || s === 'overdue';
        return [
          ...tasks.filter((t) => isOpen(t.status)),
          ...tasks.filter((t) => !isOpen(t.status)),
        ];
      },

      activeTaskproofCount() {
        return (this.taskproofTasks || []).filter(
          (t) => t.status === 'collecting' || t.status === 'overdue'
        ).length;
      },

      filteredProgressMembers(shortCode) {
        const detail = this.taskproofProgress && this.taskproofProgress[shortCode];
        if (!detail || !Array.isArray(detail.members)) return [];
        const filter = (this.taskproofProgressFilter && this.taskproofProgressFilter[shortCode]) || 'all';
        if (filter === 'done') return detail.members.filter((m) => m.status === 'done');
        if (filter === 'pending') return detail.members.filter((m) => m.status !== 'done');
        return detail.members;
      },

      async fetchTaskProgress(shortCode) {
        if (!shortCode) return;
        this.taskproofProgressLoading = { ...this.taskproofProgressLoading, [shortCode]: true };
        this.taskproofProgressError = { ...this.taskproofProgressError, [shortCode]: '' };
        try {
          const res = await fetch('/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/progress');
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.taskproofProgressError = {
              ...this.taskproofProgressError,
              [shortCode]: data.error || 'Không tải được tiến độ',
            };
            return;
          }
          this.taskproofProgress = { ...this.taskproofProgress, [shortCode]: data };
        } catch (e) {
          this.taskproofProgressError = {
            ...this.taskproofProgressError,
            [shortCode]: e.message || 'Không tải được tiến độ',
          };
        } finally {
          this.taskproofProgressLoading = { ...this.taskproofProgressLoading, [shortCode]: false };
        }
      },

      async toggleTaskExpand(shortCode) {
        const next = !this.taskproofExpanded[shortCode];
        this.taskproofExpanded = { ...this.taskproofExpanded, [shortCode]: next };
        if (next && !this.taskproofProgress[shortCode]) {
          await this.fetchTaskProgress(shortCode);
        }
      },

      async fetchTaskproofData() {
        this.loadingTaskproof = true;
        try {
          const res = await fetch('/api/taskproof');
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.showToast(data.error || 'Lỗi tải Task proof', 'error');
            return;
          }
          if (data.engine) {
            this.taskproofEngine = data.engine.mode === 'sift' ? 'sift' : 'hybrid';
            this.taskproofEngineNotice = data.engine.notice || '';
          }
          this.taskproofSettings = { ...this.taskproofSettings, ...(data.settings || {}) };
          const exclude = (data.settings && data.settings.remind_exclude_uids) || [];
          this.taskproofExcludeText = Array.isArray(exclude) ? exclude.join('\n') : '';
          this.taskproofMembers = data.members || [];
          this.taskproofMaps = data.maps || [];
          this.taskproofTasks = data.tasks || [];
          if (Object.keys(this.taskproofExpanded || {}).length === 0) {
            const autoExpand = {};
            const active = this.taskproofTasks
              .filter((t) => t.status === 'collecting' || t.status === 'overdue')
              .slice(0, 3);
            for (const t of active) autoExpand[t.short_code] = true;
            this.taskproofExpanded = autoExpand;
          }
          const expandedCodes = this.taskproofTasks
            .filter((t) => this.taskproofExpanded && this.taskproofExpanded[t.short_code])
            .map((t) => t.short_code);
          if (expandedCodes.length > 0) {
            await Promise.all(expandedCodes.map((code) => this.fetchTaskProgress(code)));
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loadingTaskproof = false;
        }
      },

      stripTaskproofUid(raw) {
        const value = String(raw || '').trim();
        const match = value.match(/^(.+)_(\d+)$/);
        return match ? match[1] : value;
      },

      taskproofExcludeIds() {
        const seen = new Set();
        const out = [];
        for (const part of String(this.taskproofExcludeText || '').split(/[\s,;]+/)) {
          const id = part.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push(id);
        }
        return out;
      },

      taskproofExcludeSet() {
        return new Set(
          this.taskproofExcludeIds().map((id) => this.stripTaskproofUid(id)).filter(Boolean)
        );
      },

      isTaskproofExcluded(userId, excludeSet) {
        const want = this.stripTaskproofUid(userId);
        if (!want) return false;
        const set = excludeSet || this.taskproofExcludeSet();
        return set.has(want);
      },

      taskproofAutoSkipLabel(userId, displayName) {
        const id = this.stripTaskproofUid(userId);
        if (id && id === this.stripTaskproofUid(this.taskproofSettings.official_bot_uid)) {
          return 'Bot chính thức — đã bỏ qua';
        }
        if (id && id === this.stripTaskproofUid(this.taskproofSettings.zca_own_uid)) {
          return 'Tài khoản phụ — đã bỏ qua';
        }
        const name = String(displayName || '').trim();
        if (/^bot culi của baro$/i.test(name) || /^bot\b/i.test(name)) return 'Bot — đã bỏ qua';
        return '';
      },

      taskproofMemberGroups() {
        const query = String(this.taskproofMemberQuery || '').trim().toLowerCase();
        const excludeSet = this.taskproofExcludeSet();
        const groups = [];
        const index = new Map();
        for (const row of this.taskproofMembers || []) {
          const userId = String(row.user_id || '');
          const displayName = String(row.display_name || userId || 'Thành viên');
          const title = row.group_name ? String(row.group_name) : 'Nhóm chưa đặt tên';
          const subtitle = String(row.zca_group_id || '');
          const hay = (displayName + ' ' + userId + ' ' + title + ' ' + subtitle).toLowerCase();
          if (query && !hay.includes(query)) continue;
          const key = subtitle || title;
          let group = index.get(key);
          if (!group) {
            group = { key, title, subtitle, members: [] };
            index.set(key, group);
            groups.push(group);
          }
          group.members.push({
            user_id: userId,
            label: displayName,
            excluded: this.isTaskproofExcluded(userId, excludeSet),
            autoSkip: this.taskproofAutoSkipLabel(userId, displayName),
          });
        }
        for (const group of groups) {
          group.members.sort((a, b) => {
            if (a.excluded !== b.excluded) return a.excluded ? -1 : 1;
            if (Boolean(a.autoSkip) !== Boolean(b.autoSkip)) return a.autoSkip ? 1 : -1;
            return a.label.localeCompare(b.label, 'vi');
          });
        }
        return groups;
      },

      taskproofRosterCount() {
        const excludeSet = this.taskproofExcludeSet();
        const active = new Set();
        const excluded = new Set();
        for (const row of this.taskproofMembers || []) {
          const id = this.stripTaskproofUid(row.user_id);
          if (!id || this.taskproofAutoSkipLabel(id, row.display_name)) continue;
          if (excludeSet.has(id)) excluded.add(id);
          else active.add(id);
        }
        return { active: active.size, excluded: excluded.size };
      },

      taskproofOrphanExcludes() {
        const known = new Set(
          (this.taskproofMembers || []).map((row) => this.stripTaskproofUid(row.user_id)).filter(Boolean)
        );
        return [...this.taskproofExcludeSet()].filter((id) => !known.has(id));
      },

      async putTaskproofExcludeIds(ids) {
        const res = await fetch('/api/taskproof/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ remind_exclude_uids: ids }),
        });
        const data = await this.readApiJson(res);
        if (!data.success) {
          this.showToast(data.error || 'Không lưu được loại trừ', 'error');
          return false;
        }
        const exclude = (data.settings && data.settings.remind_exclude_uids) || [];
        this.taskproofExcludeText = Array.isArray(exclude) ? exclude.join('\n') : '';
        this.taskproofSettings.remind_exclude_uids = Array.isArray(exclude) ? exclude : [];
        return true;
      },

      async toggleTaskproofExclude(userId) {
        const want = this.stripTaskproofUid(userId);
        if (!want || this.taskproofExcludeBusy) return;
        const removing = this.isTaskproofExcluded(want);
        const next = [];
        const seen = new Set();
        for (const id of this.taskproofExcludeIds()) {
          const stripped = this.stripTaskproofUid(id);
          if (!stripped || stripped === want || seen.has(stripped)) continue;
          seen.add(stripped);
          next.push(stripped);
        }
        if (!removing) next.push(want);
        this.taskproofExcludeBusy = userId;
        try {
          const ok = await this.putTaskproofExcludeIds(next);
          if (ok) {
            this.showToast(removing ? 'Đã tính người này vào task' : 'Đã loại trừ khỏi task');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.taskproofExcludeBusy = '';
        }
      },

      async reloadTaskproofMembers() {
        if (this.loadingTaskproofMembers) return;
        this.loadingTaskproofMembers = true;
        try {
          const res = await fetch('/api/taskproof/members/refresh', { method: 'POST' });
          const data = await this.readApiJson(res);
          if (Array.isArray(data.members)) this.taskproofMembers = data.members;
          if (!data.success) {
            if (data.error === 'not_listening') {
              this.showToast('Worker chưa đăng nhập. Bấm Đánh thức worker, rồi tải lại tên.', 'error');
            } else {
              this.showToast(data.error || data.hint || 'Không tải được tên thành viên', 'error');
            }
            return;
          }
          const count = (this.taskproofMembers || []).length;
          this.showToast(count ? ('Đã tải ' + count + ' thành viên') : 'Chưa thấy thành viên. Hãy liên kết nhóm rồi tải lại.');
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loadingTaskproofMembers = false;
        }
      },

      async saveTaskproofExcludeText() {
        if (this.taskproofExcludeBusy) return;
        const ids = [];
        const seen = new Set();
        for (const id of this.taskproofExcludeIds()) {
          const stripped = this.stripTaskproofUid(id);
          if (!stripped || seen.has(stripped)) continue;
          seen.add(stripped);
          ids.push(stripped);
        }
        this.taskproofExcludeBusy = '*';
        try {
          const ok = await this.putTaskproofExcludeIds(ids);
          if (ok) this.showToast('Đã lưu UID loại trừ');
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.taskproofExcludeBusy = '';
        }
      },

      async saveTaskproofSettings() {
        this.savingTaskproof = true;
        try {
          const payload = {
            ...this.taskproofSettings,
            remind_exclude_uids: this.taskproofExcludeText,
          };
          const res = await fetch('/api/taskproof/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            if (data.engine) {
              this.taskproofEngine = data.engine.mode === 'sift' ? 'sift' : 'hybrid';
              this.taskproofEngineNotice = data.engine.notice || '';
            }
            this.taskproofSettings = { ...this.taskproofSettings, ...(data.settings || {}) };
            const exclude = (data.settings && data.settings.remind_exclude_uids) || [];
            this.taskproofExcludeText = Array.isArray(exclude) ? exclude.join('\n') : '';
            this.showToast('Đã lưu cài đặt Task proof');
          } else {
            this.showToast(data.error || 'Lỗi lưu cài đặt', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingTaskproof = false;
        }
      },

      async saveGroupMapRow() {
        try {
          const res = await fetch('/api/taskproof/group-map', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(this.newGroupMap),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.taskproofMaps = data.maps || [];
            this.newGroupMap = { official_chat_id: '', zca_group_id: '', display_name: '' };
            this.showToast('Đã lưu map nhóm');
            await this.fetchTaskproofData();
          } else {
            this.showToast(data.error || 'Không lưu được map', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async deleteGroupMapRow(officialChatId) {
        if (!confirm('Xóa map này? Task mở của nhóm sẽ về trạng thái chưa liên kết (không bị hủy).')) return;
        try {
          const res = await fetch('/api/taskproof/group-map/' + encodeURIComponent(officialChatId), { method: 'DELETE' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.taskproofMaps = data.maps || [];
            this.showToast('Đã xóa map');
            await this.fetchTaskproofData();
          } else {
            this.showToast(data.error || 'Không xóa được map', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async dongTask(shortCode) {
        if (!confirm('Đóng task ' + shortCode + ' và gửi báo cáo với minh chứng đã nộp?')) return;
        try {
          const res = await fetch('/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/dong', { method: 'POST' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã đóng ' + shortCode);
            await this.fetchTaskproofData();
          } else {
            this.showToast(data.error || 'Không đóng được', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async huyTask(shortCode) {
        if (!confirm('Hủy task ' + shortCode + '? Không gửi báo cáo, xóa minh chứng.')) return;
        try {
          const res = await fetch('/api/taskproof/tasks/' + encodeURIComponent(shortCode) + '/huy', { method: 'POST' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã hủy ' + shortCode);
            await this.fetchTaskproofData();
          } else {
            this.showToast(data.error || 'Không hủy được', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async saveGeminiModel() {
        if (this.savingGeminiModel) return;
        this.savingGeminiModel = true;
        try {
          const model = String(this.taskproofSettings.gemini_model || '').trim() || 'gemini-3.5-flash-lite';
          const res = await fetch('/api/taskproof/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ gemini_model: model }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.taskproofSettings = { ...this.taskproofSettings, ...(data.settings || {}) };
            this.showToast('Đã lưu Gemini Model: ' + this.taskproofSettings.gemini_model);
          } else {
            this.showToast(data.error || 'Lỗi lưu Gemini Model', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingGeminiModel = false;
        }
      },

      async switchTaskproofEngine(mode) {
        if (this.switchingEngine || this.taskproofEngine === mode) return;
        this.switchingEngine = true;
        try {
          const res = await fetch('/api/taskproof/engine', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode }),
          });
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.showToast(data.error || 'Không đổi được chế độ chấm ảnh', 'error');
            return;
          }
          this.taskproofEngine = data.mode === 'sift' ? 'sift' : 'hybrid';
          this.taskproofEngineNotice = data.notice || '';
          if (data.worker_error) {
            this.showToast('Đã lưu trên bot. Worker chưa nhận: ' + data.worker_error, 'warning');
          } else {
            this.showToast(this.taskproofEngine === 'sift' ? 'Mặc định cho task mới: SIFT (dự phòng)' : 'Mặc định cho task mới: Hybrid (AI)');
          }
          await this.fetchTaskproofData();
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.switchingEngine = false;
        }
      },

      async wakeTaskproofWorker() {
        this.wakingWorker = true;
        try {
          const res = await fetch('/api/taskproof/wake-worker', { method: 'POST' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Worker: ' + (data.state || 'ok'));
          } else {
            this.showToast(data.error || data.hint || 'Không gọi được worker', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.wakingWorker = false;
        }
      },
    };
  };
})();
