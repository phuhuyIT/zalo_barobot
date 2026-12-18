(function () {
  const VN_ISO_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const TAB_FRESH_MS = 15_000;

  function vietnamTodayIso() {
    return VN_ISO_DATE_FMT.format(new Date());
  }

  function mergeSlices(base, slices) {
    for (const slice of slices) {
      Object.defineProperties(base, Object.getOwnPropertyDescriptors(slice));
    }
    return base;
  }

  window.app = function app() {
    const core = {
      activeTab: 'dashboard',
      isDesktop: window.matchMedia ? window.matchMedia('(min-width: 768px)').matches : window.innerWidth >= 768,
      tabLoadedAt: {},
      toastTimer: null,
      mobileMenuOpen: false,
      loading: false,
      savingConfig: false,
      actionLoading: null,
      schedules: [],
      configData: { squads: [], schedules: [], recipients: [] },
      expandedSchedules: { main_duty: true },
      confirmSendAllModal: false,
      toast: { show: false, message: '', type: 'success' },
      previewModal: { open: false, key: '', text: '', date: '', tab: '', targetMode: '', copied: false },

      // F12 Recipients State
      recipientsList: [],
      loadingRecipients: false,
      recipientModal: { open: false, mode: 'create', key: '', display_name: '', chat_id: '', saving: false },
      deleteRecipientModal: { open: false, key: '', display_name: '', assignedSchedules: [], deleting: false },

      // F13 Leave Stats State
      leaveStatsData: { unit: '', totalTurns: 0, latestTurnDate: '', stats: [] },
      leaveStatsTabName: '',
      loadingLeaveStats: false,
      sendingLeaveStats: false,

      overviewDate: vietnamTodayIso(),
      overviewItems: [
        { key: 'main_duty', title: 'Tiểu đội 2', note: 'Lịch trực cổng', text: '', error: '', loading: false },
        { key: 'culi_duty', title: 'Tiểu đội culi', note: 'Lịch trực cổng đêm', text: '', error: '', loading: false },
        { key: 'patrol_summary', title: 'Đi tuần', note: 'Hai trụ sở và cột Đi tuần', bar: 'Lịch trong ngày', text: '', error: '', loading: false },
      ],

      init() {
        if (window.matchMedia) {
          const mq = window.matchMedia('(min-width: 768px)');
          const onChange = (e) => { this.isDesktop = e.matches; };
          if (mq.addEventListener) mq.addEventListener('change', onChange);
          else if (mq.addListener) mq.addListener(onChange);
        }
        this.loadTab('dashboard', { force: true });
      },

      vietnamTodayIso() {
        return vietnamTodayIso();
      },

      addDaysIso(iso, days) {
        const [year, month, day] = String(iso || '').split('-').map(Number);
        if (!year || !month || !day) return '';
        const date = new Date(Date.UTC(year, month - 1, day));
        date.setUTCDate(date.getUTCDate() + days);
        const nextYear = date.getUTCFullYear();
        const nextMonth = String(date.getUTCMonth() + 1).padStart(2, '0');
        const nextDay = String(date.getUTCDate()).padStart(2, '0');
        return `${nextYear}-${nextMonth}-${nextDay}`;
      },

      isoToDmy(iso) {
        const match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!match) return '';
        return `${match[3]}/${match[2]}/${match[1]}`;
      },

      setOverviewDate(iso) {
        if (!iso || iso === this.overviewDate) {
          this.loadOverview();
          return;
        }
        this.overviewDate = iso;
        this.loadOverview();
      },

      async loadOverview() {
        const targetDate = this.isoToDmy(this.overviewDate);
        if (!targetDate) return;
        this.overviewItems.forEach((card) => {
          card.loading = true;
          card.error = '';
        });
        await Promise.all(
          this.overviewItems.map(async (card) => {
            try {
              const res = await fetch('/api/schedules/' + encodeURIComponent(card.key) + '/preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ targetDate }),
              });
              const data = await this.readApiJson(res);
              if (res.ok && data.success) {
                card.text = data.text || '';
              } else {
                card.text = '';
                card.error = data.error || 'Chưa có lịch';
              }
            } catch (err) {
              card.text = '';
              card.error = err.message || 'Không tải được lịch';
            } finally {
              card.loading = false;
            }
          })
        );
      },

      scheduleSummary(sc) {
        const when = sc.effectiveSendNextDay ? 'ngày mai' : 'hôm nay';
        const on = sc.enabled ? 'Tự gửi' : 'Tắt';
        const groups = (sc.recipients || []).length;
        return ' · ' + on + ' ' + (sc.autoSendTime || 'chưa hẹn') + ', lấy ' + when + ', ' + groups + ' nhóm';
      },

      pageName() {
        const names = {
          dashboard: 'Tổng quan',
          patrol: 'Tuần tra',
          'leave-stats': 'Tranh thủ',
          taskproof: 'Minh chứng',
          config: 'Cài đặt',
          history: 'Nhật ký',
        };
        return names[this.activeTab] || 'Barobot';
      },

      showToast(msg, type = 'success') {
        clearTimeout(this.toastTimer);
        this.toast = { show: true, message: msg, type };
        this.toastTimer = setTimeout(() => { this.toast.show = false; }, 4000);
      },

      get activeSchedulesCount() {
        return this.schedules.filter((s) => s.effectiveEnabled).length;
      },

      async loadTab(tab, { force = false } = {}) {
        const now = Date.now();
        if (!force && this.tabLoadedAt[tab] && now - this.tabLoadedAt[tab] < TAB_FRESH_MS) {
          return;
        }
        this.tabLoadedAt[tab] = now;
        if (tab === 'dashboard') {
          await Promise.all([this.fetchSchedules(), this.loadOverview(), this.fetchGeminiUsage()]);
        } else if (tab === 'leave-stats') {
          await this.fetchLeaveStats();
        } else if (tab === 'config' || tab === 'recipients') {
          await Promise.all([this.fetchConfig(), this.fetchExternalDuty(), this.fetchRecipients()]);
        } else if (tab === 'history') {
          await Promise.all([
            this.fetchHistorySummary(),
            this.fetchHistoryEntries('schedule'),
            this.fetchHistoryEntries('patrol'),
            this.fetchHistoryEntries('taskproof'),
          ]);
        } else if (tab === 'patrol') {
          await this.fetchPatrolData();
        } else if (tab === 'taskproof') {
          await this.fetchTaskproofData();
        }
      },

      selectTab(tab) {
        const jumpRecipients = tab === 'recipients';
        if (jumpRecipients) tab = 'config';
        this.activeTab = tab;
        this.mobileMenuOpen = false;
        this.loadTab(tab, { force: false });
        if (jumpRecipients) {
          this.$nextTick(() => document.getElementById('nhom-nhan')?.scrollIntoView());
        }
      },

      refreshCurrentTab() {
        this.loadTab(this.activeTab, { force: true });
      },

      geminiUsage: [],
      usageLoading: false,
      usageError: false,
      async fetchGeminiUsage() {
        if (this.usageLoading) return;
        this.usageLoading = true;
        this.usageError = false;
        try {
          const res = await fetch('/api/gemini-usage');
          const data = await res.json();
          if (!res.ok || !data.success) throw new Error(data.error);
          this.geminiUsage = data.models;
        } catch {
          this.usageError = true;
        } finally {
          this.usageLoading = false;
        }
      },

      async fetchSchedules() {
        this.loading = true;
        try {
          const res = await fetch('/api/schedules');
          const data = await this.readApiJson(res);
          if (data.success) {
            this.schedules = data.schedules;
          } else {
            this.showToast(data.error || 'Lỗi tải danh sách lịch', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loading = false;
        }
      },

      async openPreview(key, targetDateMode) {
        this.actionLoading = key;
        try {
          const sc = this.schedules.find((s) => s.key === key);
          const mode = targetDateMode || (sc?.effectiveSendNextDay ? 'tomorrow' : 'today');
          const body = mode ? { targetDate: mode } : {};

          const res = await fetch('/api/schedules/' + key + '/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.previewModal = {
              open: true,
              key: key,
              text: data.text,
              date: data.lookupDate,
              tab: data.effectiveTabName,
              targetMode: mode,
              copied: false,
            };
          } else {
            this.showToast(data.error || 'Lỗi xem trước lịch', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.actionLoading = null;
        }
      },

      async switchPreviewDate(mode) {
        await this.openPreview(this.previewModal.key, mode);
      },

      copyPreviewText() {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(this.previewModal.text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = this.previewModal.text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        this.previewModal.copied = true;
        this.showToast('Đã sao chép nội dung tin nhắn!');
        setTimeout(() => { this.previewModal.copied = false; }, 2000);
      },

      async sendFromPreview() {
        const key = this.previewModal.key;
        const targetDate = this.previewModal.date;
        this.previewModal.open = false;
        await this.triggerSend(key, targetDate);
      },

      async triggerSend(key, targetDate) {
        this.actionLoading = key;
        try {
          const body = targetDate ? { targetDate } : {};
          const res = await fetch('/api/schedules/' + key + '/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await this.readApiJson(res);
          if (res.ok && data.success) {
            this.showToast('Đã gửi thành công lịch ' + key + ' cho ngày ' + (data.result?.lookupDate || '') + '!');
            await this.fetchSchedules();
          } else {
            this.showToast(data.error || 'Gửi lịch thất bại', data.status === 'partial' || data.status === 'held' ? 'warning' : 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.actionLoading = null;
        }
      },

      async confirmAndSendAll() {
        this.confirmSendAllModal = false;
        this.loading = true;
        try {
          const results = await Promise.all(
            this.schedules.map(async (s) => {
              const res = await fetch('/api/schedules/' + s.key + '/send', { method: 'POST' });
              const data = await this.readApiJson(res);
              return { key: s.key, ok: Boolean(res.ok && data.success), error: data.error };
            })
          );
          const failed = results.filter((r) => !r.ok);
          if (failed.length === 0) {
            this.showToast('Đã kích hoạt gửi tất cả lịch thành công!');
          } else {
            const details = failed.map((f) => f.key + ': ' + (f.error || 'Gửi thất bại')).join(' · ');
            this.showToast(details, failed.length === results.length ? 'error' : 'warning');
          }
          await this.fetchSchedules();
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loading = false;
        }
      },

      // ==========================================
      // F12 RECIPIENTS LOGIC
      // ==========================================
      async fetchRecipients() {
        this.loadingRecipients = true;
        try {
          const res = await fetch('/api/recipients');
          const data = await this.readApiJson(res);
          if (data.success) {
            this.recipientsList = data.recipients;
          } else {
            this.showToast(data.error || 'Lỗi tải danh sách người nhận', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loadingRecipients = false;
        }
      },

      openCreateRecipient() {
        this.recipientModal = {
          open: true,
          mode: 'create',
          key: '',
          display_name: '',
          chat_id: '',
          saving: false,
        };
      },

      openEditRecipient(r) {
        this.recipientModal = {
          open: true,
          mode: 'edit',
          key: r.key,
          display_name: r.display_name,
          chat_id: r.chat_id,
          saving: false,
        };
      },

      async saveRecipientForm() {
        const { key, display_name, chat_id, mode } = this.recipientModal;
        if (!key || !display_name || !chat_id) {
          this.showToast('Vui lòng điền đầy đủ Mã, Tên hiển thị và Chat ID', 'error');
          return;
        }

        this.recipientModal.saving = true;
        try {
          const url = mode === 'create' ? '/api/recipients' : '/api/recipients/' + encodeURIComponent(key);
          const method = mode === 'create' ? 'POST' : 'PUT';

          const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key, display_name, chat_id }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast(mode === 'create' ? 'Thêm người nhận thành công!' : 'Cập nhật người nhận thành công!');
            this.recipientModal.open = false;
            this.tabLoadedAt = {};
            await Promise.all([this.fetchRecipients(), this.fetchConfig()]);
          } else {
            this.showToast(data.error || 'Lỗi lưu người nhận', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.recipientModal.saving = false;
        }
      },

      confirmDeleteRecipient(r) {
        this.deleteRecipientModal = {
          open: true,
          key: r.key,
          display_name: r.display_name,
          assignedSchedules: r.assignedSchedules || [],
          deleting: false,
        };
      },

      async executeDeleteRecipient() {
        this.deleteRecipientModal.deleting = true;
        try {
          const res = await fetch('/api/recipients/' + encodeURIComponent(this.deleteRecipientModal.key), {
            method: 'DELETE',
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast(data.message || 'Đã xóa người nhận thành công!');
            this.deleteRecipientModal.open = false;
            this.tabLoadedAt = {};
            await Promise.all([this.fetchRecipients(), this.fetchConfig(), this.fetchSchedules()]);
          } else {
            this.showToast(data.error || 'Lỗi xóa người nhận', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.deleteRecipientModal.deleting = false;
        }
      },

      toggleScheduleRecipient(sc, rKey) {
        if (!sc.recipients) sc.recipients = [];
        const idx = sc.recipients.indexOf(rKey);
        if (idx >= 0) {
          sc.recipients.splice(idx, 1);
        } else {
          sc.recipients.push(rKey);
        }
      },

      // ==========================================
      // F13 LEAVE STATS LOGIC
      // ==========================================
      async fetchLeaveStats() {
        this.loadingLeaveStats = true;
        try {
          const res = await fetch('/api/leave-stats');
          const data = await this.readApiJson(res);
          if (data.success) {
            this.leaveStatsData = data.data;
            this.leaveStatsTabName = data.tabName;
          } else {
            this.showToast(data.error || 'Lỗi tải thống kê tranh thủ', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loadingLeaveStats = false;
        }
      },

      async previewLeaveStats() {
        await this.openPreview('leave_stats');
      },

      async sendLeaveStatsDirect() {
        this.sendingLeaveStats = true;
        try {
          const res = await fetch('/api/schedules/leave_stats/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã gửi thống kê tranh thủ tới nhóm thành công!');
            await this.fetchSchedules();
          } else {
            this.showToast(data.error || 'Gửi thống kê thất bại', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.sendingLeaveStats = false;
        }
      },

      // ==========================================
      // CONFIG
      // ==========================================
      async fetchConfig() {
        try {
          const res = await fetch('/api/config');
          const data = await this.readApiJson(res);
          if (data.success) {
            this.configData = {
              squads: data.squads.map((sq) => ({
                ...sq,
                sheetTab: sq.effectiveTab,
                sendNextDay: sq.effectiveSendNextDay,
              })),
              schedules: data.schedules.map((sc) => ({
                ...sc,
                sheetTab: sc.sheetTabOverride || '',
                autoSendTime: sc.effectiveSendTime || '',
                enabled: sc.effectiveEnabled,
                sendNextDay: sc.effectiveSendNextDay,
                recipients: [...(sc.effectiveRecipients || sc.defaultRecipients || [])],
              })),
              recipients: data.recipients || [],
            };
            if (!this.expandedSchedules || Object.keys(this.expandedSchedules).length === 0) {
              this.expandedSchedules = { main_duty: true };
            }
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      isScheduleExpanded(key) {
        if (!this.expandedSchedules) {
          this.expandedSchedules = { main_duty: true };
        }
        if (this.expandedSchedules[key] === undefined) {
          return key === 'main_duty';
        }
        return Boolean(this.expandedSchedules[key]);
      },

      toggleScheduleExpand(key) {
        if (!this.expandedSchedules) {
          this.expandedSchedules = { main_duty: true };
        }
        if (this.expandedSchedules[key] === undefined) {
          this.expandedSchedules[key] = (key === 'main_duty');
        }
        this.expandedSchedules[key] = !this.expandedSchedules[key];
      },

      expandAllSchedules() {
        if (!this.expandedSchedules) this.expandedSchedules = {};
        if (this.configData?.schedules) {
          this.configData.schedules.forEach((sc) => {
            this.expandedSchedules[sc.key] = true;
          });
        }
      },

      collapseAllSchedules() {
        if (!this.expandedSchedules) this.expandedSchedules = {};
        if (this.configData?.schedules) {
          this.configData.schedules.forEach((sc) => {
            this.expandedSchedules[sc.key] = false;
          });
        }
      },

      get configActiveCount() {
        return (this.configData?.schedules || []).filter((s) => s.enabled).length;
      },

      getSquadDisplayName(squadKey) {
        if (!squadKey) return '';
        const sq = (this.configData.squads || []).find((s) => s.key === squadKey);
        return sq ? sq.displayName : squadKey;
      },

      getRecipientNamesSummary(recipientsList) {
        if (!recipientsList || recipientsList.length === 0) return 'Chưa gán nhóm';
        const names = recipientsList.map((rKey) => {
          const found = (this.configData.recipients || []).find((r) => r.key === rKey);
          return found ? found.display_name : rKey;
        });
        if (names.length <= 2) return names.join(', ');
        return names.slice(0, 2).join(', ') + ` (+${names.length - 2})`;
      },

      setTimePreset(sc, time) {
        sc.autoSendTime = time;
      },

      resetSquadTab(sq) {
        sq.sheetTab = sq.defaultTab;
      },

      async saveConfig() {
        this.savingConfig = true;
        try {
          const payload = {
            squads: this.configData.squads.map((sq) => ({
              key: sq.key,
              sheetTab: sq.sheetTab,
              sendNextDay: sq.sendNextDay,
            })),
            schedules: this.configData.schedules.map((sc) => ({
              key: sc.key,
              sheetTab: sc.sheetTab,
              autoSendTime: sc.autoSendTime,
              enabled: sc.enabled,
              sendNextDay: sc.sendNextDay,
              recipients: sc.recipients || [],
            })),
          };

          const res = await fetch('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã lưu cấu hình thành công!');
            this.tabLoadedAt = {};
            await Promise.all([this.fetchConfig(), this.fetchSchedules(), this.fetchLeaveStats()]);
          } else {
            this.showToast(data.error || 'Lỗi lưu cấu hình', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingConfig = false;
        }
      },

      async readApiJson(res) {
        const raw = await res.text();
        if (!raw) return { success: false, error: 'HTTP ' + res.status };
        try {
          return JSON.parse(raw);
        } catch {
          return { success: false, error: raw.slice(0, 180) };
        }
      },
    };

    return mergeSlices(core, [
      window.createHistorySlice(),
      window.createPatrolSlice(),
      window.createTaskproofSlice(),
    ]);
  };

  window.initAddProofMenus();
})();
