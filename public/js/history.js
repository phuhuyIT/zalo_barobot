(function () {
  window.createHistorySlice = function createHistorySlice() {
    return {
      historyPages: { schedule: 1, patrol: 1, taskproof: 1 },
      historyLists: {
        schedule: { total: 0, entries: [] },
        patrol: { total: 0, entries: [] },
        taskproof: { total: 0, entries: [] },
      },
      historySummaryLoaded: false,
      historySummary: {
        schedules: { total: 0, success: 0, failure: 0, successRate: null, squads: [] },
        patrol: { reminders: 0, schedulesSent: 0 },
        taskproof: { success: 0, dong: 0, huy: 0 },
      },
      historyColumns: [
        { kind: 'schedule', title: 'Lịch đã gửi' },
        { kind: 'patrol', title: 'Lịch tuần tra đã gửi' },
        { kind: 'taskproof', title: 'Minh chứng đã gửi' },
      ],

      historyPageCount(kind) {
        const total = (this.historyLists[kind] && this.historyLists[kind].total) || 0;
        return Math.max(1, Math.ceil(total / 30));
      },

      historyRange(kind) {
        const total = (this.historyLists[kind] && this.historyLists[kind].total) || 0;
        if (!total) return '0 mục';
        const page = this.historyPages[kind] || 1;
        const start = (page - 1) * 30 + 1;
        const end = Math.min(page * 30, total);
        return start + '–' + end + ' / ' + total;
      },

      historyResultLabel(result) {
        const labels = {
          success: 'Thành công',
          failure: 'Thất bại',
          reminder: 'Nhắc',
          quota: 'Đủ việc',
          dong: '/dong',
          huy: '/huy',
        };
        return labels[result] || result;
      },

      historyResultClass(result) {
        if (result === 'failure' || result === 'huy') return 'text-rose-400';
        if (result === 'reminder') return 'text-amber-300';
        if (result === 'dong') return 'text-sky-300';
        return 'text-emerald-400';
      },

      async fetchHistoryEntries(kind) {
        const page = this.historyPages[kind] || 1;
        try {
          const res = await fetch('/api/history/entries?kind=' + encodeURIComponent(kind) + '&page=' + page);
          const data = await this.readApiJson(res);
          if (!data.success) {
            this.showToast(data.error || 'Không tải được nhật ký', 'error');
            return;
          }
          this.historyLists[kind] = { total: data.total || 0, entries: data.entries || [] };
          const pages = this.historyPageCount(kind);
          if (page > pages) {
            this.historyPages[kind] = pages;
            await this.fetchHistoryEntries(kind);
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async changeHistoryPage(kind, delta) {
        const next = (this.historyPages[kind] || 1) + delta;
        if (next < 1 || next > this.historyPageCount(kind)) return;
        this.historyPages[kind] = next;
        await this.fetchHistoryEntries(kind);
      },

      async fetchHistorySummary() {
        try {
          const res = await fetch('/api/history/summary');
          const data = await this.readApiJson(res);
          if (data.success) {
            this.historySummary = {
              schedules: data.schedules,
              patrol: data.patrol,
              taskproof: data.taskproof,
            };
            this.historySummaryLoaded = true;
          } else {
            this.showToast(data.error || 'Không tải được thống kê nhật ký', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      fmtCount(n) {
        if (!this.historySummaryLoaded) return '…';
        return new Intl.NumberFormat('vi-VN').format(Number(n) || 0);
      },

      formatRate(rate) {
        if (!this.historySummaryLoaded) return '…';
        if (rate === null || rate === undefined) return '—';
        return rate + '%';
      },

      pieBackground(slices) {
        const parts = (slices || []).filter((slice) => slice.value > 0);
        const total = parts.reduce((sum, slice) => sum + slice.value, 0);
        if (!total) return '#3f3f46';
        let cursor = 0;
        const stops = parts.map((slice) => {
          const start = cursor;
          cursor += (slice.value / total) * 360;
          return slice.color + ' ' + start + 'deg ' + cursor + 'deg';
        });
        return 'conic-gradient(' + stops.join(', ') + ')';
      },

      get scheduleSlices() {
        const colors = ['#38BDF8', '#FBBF24', '#34D399', '#A78BFA', '#FB7185'];
        const squads = (this.historySummary.schedules && this.historySummary.schedules.squads) || [];
        return squads.map((squad, index) => ({
          key: squad.key,
          label: squad.label,
          value: squad.total,
          color: colors[index % colors.length],
        }));
      },

      get taskproofSlices() {
        const taskproof = this.historySummary.taskproof || { success: 0, dong: 0, huy: 0 };
        return [
          { key: 'success', label: 'Đủ việc', value: taskproof.success, color: '#34D399' },
          { key: 'dong', label: '/dong', value: taskproof.dong, color: '#38BDF8' },
          { key: 'huy', label: '/huy', value: taskproof.huy, color: '#FB7185' },
        ];
      },

      get taskproofClosed() {
        const taskproof = this.historySummary.taskproof || { success: 0, dong: 0, huy: 0 };
        return Number(taskproof.success || 0) + Number(taskproof.dong || 0) + Number(taskproof.huy || 0);
      },
    };
  };
})();
