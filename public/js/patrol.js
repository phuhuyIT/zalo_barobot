(function () {
  const PATROL_TIME_FMT = new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const PATROL_DATE_FMT = new Intl.DateTimeFormat('vi-VN');

  window.createPatrolSlice = function createPatrolSlice() {
    return {
      patrolMembers: [],
      patrolSites: [],
      patrolDailyStatuses: [],
      patrolReporterStatuses: [],
      patrolSummaryStatus: null,
      platoonLeaderChatId: '',
      savingPlatoonLeader: false,
      savingExternalDuty: false,
      sendingPartnerAlert: false,
      externalDuty: {
        partnerLeaderUserId: '',
        extraEditorIdsText: '',
        partnerChatId: '',
        aliasMain: 'a2',
        aliasCuli: 'culi',
        reminderTimesInput: '17:00, 17:45',
        maxReminders: 2,
        previewText: '',
        previewHtml: '',
        previewError: '',
      },
      loadingPatrol: false,
      savingPatrolSite: false,
      newPatrolMember: { fullName: '', aliases: '' },
      testReminderTime: '06:30',
      testReminderSiteKey: '',
      simSiteKey: 'site_1',
      simText: 'tuantra ',

      applyExternalDutyPayload(dutyData) {
        if (dutyData?.success && dutyData.config) {
          this.externalDuty = {
            partnerLeaderUserId: dutyData.config.partnerLeaderUserId || '',
            extraEditorIdsText: dutyData.config.extraEditorIdsText || '',
            partnerChatId: dutyData.config.partnerChatId || '',
            aliasMain: dutyData.config.aliasMain || 'a2',
            aliasCuli: dutyData.config.aliasCuli || 'culi',
            reminderTimesInput: dutyData.config.reminderTimesInput || '17:00, 17:45',
            maxReminders: dutyData.config.maxReminders || 2,
            previewText: dutyData.previewText || '',
            previewHtml: dutyData.previewHtml || '',
            previewError: dutyData.previewError || '',
          };
        }
      },

      async fetchExternalDuty() {
        try {
          const res = await fetch('/api/external-duty');
          const data = await this.readApiJson(res);
          this.applyExternalDutyPayload(data);
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async fetchPatrolData() {
        this.loadingPatrol = true;
        try {
          const [mRes, sRes, siteRes, plRes] = await Promise.all([
            fetch('/api/patrol/members'),
            fetch('/api/patrol/status'),
            fetch('/api/patrol/sites'),
            fetch('/api/patrol/platoon-leader'),
          ]);
          const [mData, sData, siteData, plData] = await Promise.all([
            this.readApiJson(mRes),
            this.readApiJson(sRes),
            this.readApiJson(siteRes),
            this.readApiJson(plRes),
          ]);
          if (mData.success) this.patrolMembers = mData.members;
          if (sData.success) {
            this.patrolDailyStatuses = sData.dailyStatuses || [];
            this.patrolReporterStatuses = sData.reporterStatuses || [];
            this.patrolSummaryStatus = sData.summaryStatus || null;
          }
          if (siteData.success) {
            this.patrolSites = siteData.sites.map((s) => ({
              ...s,
              leaderUserId2: s.leaderUserId2 || '',
              reminderTimesInput: (s.reminderTimes || []).join(', '),
            }));
          }
          if (plData.success) {
            this.platoonLeaderChatId = plData.chatId || '';
          } else if (sData.platoonLeaderChatId) {
            this.platoonLeaderChatId = sData.platoonLeaderChatId;
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.loadingPatrol = false;
        }
      },

      async savePlatoonLeaderChatId() {
        this.savingPlatoonLeader = true;
        try {
          const res = await fetch('/api/patrol/platoon-leader', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: this.platoonLeaderChatId }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã lưu Chat ID Trung đội trưởng thành công!');
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi lưu Chat ID Trung đội trưởng', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingPlatoonLeader = false;
        }
      },

      async sendPartnerAlert() {
        this.sendingPartnerAlert = true;
        try {
          const res = await fetch('/api/external-duty/test-alert', { method: 'POST' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã gửi nhắc thử tới tiểu đội trưởng đối tác.');
            this.externalDuty.previewText = data.result?.text || this.externalDuty.previewText;
            if (data.result?.previewHtml) this.externalDuty.previewHtml = data.result.previewHtml;
          } else {
            this.showToast(data.error || 'Không gửi được nhắc thử', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.sendingPartnerAlert = false;
        }
      },

      async saveExternalDuty() {
        this.savingExternalDuty = true;
        try {
          const res = await fetch('/api/external-duty', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              partnerLeaderUserId: this.externalDuty.partnerLeaderUserId,
              partnerChatId: this.externalDuty.partnerChatId,
              extraEditorIdsText: this.externalDuty.extraEditorIdsText,
              aliasMain: this.externalDuty.aliasMain,
              aliasCuli: this.externalDuty.aliasCuli,
              reminderTimesInput: this.externalDuty.reminderTimesInput,
              maxReminders: Number(this.externalDuty.maxReminders) || 2,
            }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã lưu cấu hình phân công trực.');
            delete this.tabLoadedAt.config;
            await this.fetchExternalDuty();
          } else {
            this.showToast(data.error || 'Lỗi lưu cấu hình', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingExternalDuty = false;
        }
      },

      async savePatrolSite(site) {
        this.savingPatrolSite = true;
        try {
          const reminderTimes = (site.reminderTimesInput || '')
            .split(',')
            .map((t) => t.trim())
            .filter((t) => t.length > 0);
          const res = await fetch(`/api/patrol/sites/${site.siteKey}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              displayName: site.displayName,
              leaderUserId: site.leaderUserId,
              leaderUserId2: site.siteKey === 'site_1' ? (site.leaderUserId2 || '') : undefined,
              chatId: site.chatId,
              mergeWithSheet: site.mergeWithSheet,
              reminderTimes,
              maxReminders: parseInt(site.maxReminders, 10) || 3,
              enabled: site.enabled,
            }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast(`Đã lưu cấu hình ${site.displayName}!`);
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi lưu cấu hình site', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        } finally {
          this.savingPatrolSite = false;
        }
      },

      async addPatrolMember() {
        if (!this.newPatrolMember.fullName.trim()) {
          this.showToast('Vui lòng nhập họ và tên thành viên', 'error');
          return;
        }
        try {
          const aliases = this.newPatrolMember.aliases
            .split(',')
            .map((a) => a.trim())
            .filter((a) => a.length > 0);
          const res = await fetch('/api/patrol/members', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fullName: this.newPatrolMember.fullName, aliases }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã thêm thành viên Ban CHQS phường thành công!');
            this.newPatrolMember = { fullName: '', aliases: '' };
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi thêm thành viên', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async deletePatrolMember(id) {
        if (!confirm('Bạn có chắc chắn muốn xóa thành viên này khỏi danh sách Ban CHQS phường?')) return;
        try {
          const res = await fetch(`/api/patrol/members/${id}`, { method: 'DELETE' });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('Đã xóa thành viên khỏi danh sách');
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi xóa thành viên', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async triggerTestReminder() {
        try {
          const res = await fetch('/api/patrol/test-reminders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              time: this.testReminderTime,
              siteKey: this.testReminderSiteKey || undefined,
            }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            const r = data.result;
            this.showToast(`[Test] ${r.reason || (r.triggered ? `Đã gửi nhắc nhở #${r.reminderCount}` : 'Không kích hoạt')}`);
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi kiểm tra nhắc nhở', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async triggerSimCommand() {
        if (!this.simText.trim()) return;
        try {
          const isReporter2 = this.simSiteKey === 'site_1_r2';
          const res = await fetch('/api/patrol/simulate-command', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: this.simText,
              siteKey: isReporter2 ? 'site_1' : this.simSiteKey,
              reporterSlot: isReporter2 ? 2 : 1,
            }),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            const r = data.result;
            if (r.error) {
              this.showToast(`Phản hồi: ${r.error}`, 'error');
            } else if (r.ignoredReason) {
              this.showToast(`Bỏ qua lệnh: ${r.ignoredReason}`, 'warning');
            } else if (r.waitingForOtherReporter) {
              this.showToast('Đã nhận lịch người này. Đang chờ người còn lại ở Trụ sở 1...', 'info');
            } else if (r.waitingForOtherSite) {
              this.showToast(`Đã nhận lịch ${r.siteKey}! Đang chờ site còn lại...`, 'info');
            } else {
              this.showToast(`Thành công! Báo cáo tổng hợp đã gửi tới Trung đội trưởng.`);
            }
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi gửi lệnh giả lập', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      async resetPatrolTestState() {
        if (!confirm('Bạn có chắc muốn xóa trạng thái nộp lịch và bộ đếm nhắc nhở hôm nay để test lại từ đầu?')) return;
        try {
          const res = await fetch('/api/patrol/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const data = await this.readApiJson(res);
          if (data.success) {
            this.showToast('🧹 Đã đặt lại trạng thái tuần tra hôm nay thành công!');
            await this.fetchPatrolData();
          } else {
            this.showToast(data.error || 'Lỗi đặt lại trạng thái', 'error');
          }
        } catch (e) {
          this.showToast(e.message, 'error');
        }
      },

      site1ReporterView() {
        const site = (this.patrolSites || []).find((s) => s.siteKey === 'site_1');
        const ids = [];
        if (site && site.leaderUserId) ids.push(site.leaderUserId);
        if (site && site.leaderUserId2 && site.leaderUserId2 !== site.leaderUserId) ids.push(site.leaderUserId2);
        if (ids.length < 2) return [];
        return ids.map((userId, idx) => {
          const row = (this.patrolReporterStatuses || []).find(
            (r) => r.siteKey === 'site_1' && r.reporterUserId === userId
          );
          return {
            userId,
            label: 'Người ' + (idx + 1),
            submitted: Boolean(row && row.submitted),
            noPatrol: Boolean(row && row.submitted && row.hasPatrol === false),
            reminderCount: (row && row.reminderCount) || 0,
            members: ((row && row.selectedMembers) || []).join(', '),
          };
        });
      },

      patrolSiteStatus(siteKey) {
        return (this.patrolDailyStatuses || []).find((s) => s.siteKey === siteKey) || null;
      },

      formatTime(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        return PATROL_TIME_FMT.format(d) + ' ' + PATROL_DATE_FMT.format(d);
      },
    };
  };
})();
