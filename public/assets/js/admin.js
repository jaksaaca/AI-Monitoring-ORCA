/**
 * ================================================
 *  ORCA Master Control — Admin Logic
 *  Parses Excel, displays a read-only schedule table,
 *  and saves individual edits directly to Firestore.
 * ================================================
 */

import { uploadSchedule, getSchedule, subscribeToStudioStatus, subscribeToBranchConfig, saveScheduleRecord, deleteScheduleRecord, triggerScheduleSignal } from "./modules/firebase-db.js?v=3";
import { BRANCHES, getBranch, populateBranchSelect, populateOrgSelect, applyBranchCounts } from "./modules/config.js";

// Check Auth
const authData = JSON.parse(sessionStorage.getItem('orca_auth'));
if (!authData || (authData.role !== 'admin' && authData.role !== 'superadmin')) {
    window.location.href = 'login.html';
}
document.getElementById('nav-user').textContent = authData.username;
document.getElementById('nav-role').textContent = authData.role === 'superadmin' ? 'Superadmin' : 'Administrator';
document.getElementById('nav-avatar').textContent = authData.username.slice(0, 2).toUpperCase();

const fileInput = document.getElementById('excel-file');
const tbody = document.getElementById('schedule-body');
const btnSave = document.getElementById('btn-save-schedule');
const btnClear = document.getElementById('btn-clear-schedule');
const adminBranch = document.getElementById('admin-branch');
const adminOrganization = document.getElementById('admin-organization');

// Populate branch & org dropdowns from config
populateBranchSelect(adminBranch);
populateOrgSelect(adminOrganization);
const ccBranchEl = document.getElementById('cc-branch');
if (ccBranchEl) populateBranchSelect(ccBranchEl);

// Internal state
let scheduleData = [];
// Session tombstones: stops a re-import from re-creating a record deleted here.
// shortcut: scoped to the current branch/org and cleared on reload.
let deletedScheduleKeys = new Set();

// Duplicate rule shared by the modal and Excel import: same studio + date +
// start + end is the same session slot.
function scheduleKey(row) {
    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    return [row.studio, row.date, row.startTime, row.endTime].map(norm).join('|');
}

function pendingImportRows() {
    return scheduleData.filter(r => r._pending);
}

// Global save only ever persists pending Excel imports.
function updateImportButton() {
    if (!btnSave) return;
    const count = pendingImportRows().length;
    btnSave.disabled = count === 0;
    btnSave.classList.remove('d-none');
    if (btnSave.dataset.busy === '1') return;
    btnSave.innerHTML = `<i data-lucide="save"></i> Save Imported Schedules${count > 0 ? ` (${count})` : ''}`;
    try { lucide.createIcons(); } catch (e) { console.warn(e); }
}

// Load existing from Firebase
async function loadSchedule() {
    try {
        const branch = adminBranch.value;
        const organization = adminOrganization.value;
        scheduleData = await getSchedule(branch, organization);
        sortScheduleData();
        renderTable();
        btnClear.classList.toggle('d-none', scheduleData.length === 0);
        updateImportButton();
        // Always show Add Schedule button
        document.getElementById('btn-add-schedule').classList.remove('d-none');
    } catch (e) {
        console.warn("Could not load from Firebase:", e);
    }
}

window.addEventListener('DOMContentLoaded', loadSchedule);

// Pending imports belong to the branch/org they were parsed for. Ask before a
// target switch discards them instead of losing them silently.
function handleTargetChange(e) {
    const select = e.target;
    const previous = select.dataset.previousValue || '';
    const pending = pendingImportRows().length;
    if (pending > 0) {
        const ok = confirm(`You have ${pending} unsaved imported schedule(s). Switching branch or organization will discard them. Continue?`);
        if (!ok) {
            select.value = previous;
            return;
        }
    }
    select.dataset.previousValue = select.value;
    deletedScheduleKeys = new Set();
    loadSchedule();
}

adminBranch.dataset.previousValue = adminBranch.value;
adminOrganization.dataset.previousValue = adminOrganization.value;
adminBranch.addEventListener('change', handleTargetChange);
adminOrganization.addEventListener('change', handleTargetChange);

// File Upload Handler
fileInput.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const fileNameEl = document.getElementById('upload-filename');
    if (fileNameEl) fileNameEl.textContent = `Selected: ${file.name}`;

    const data = await file.arrayBuffer();
    // SheetJS (XLSX object loaded via CDN)
    const workbook = XLSX.read(data);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    
    // Convert to JSON array of arrays to handle dynamic columns
    const rawData = XLSX.utils.sheet_to_json(sheet, { defval: "" });
    
    const imported = rawData.map(row => {
        let startTime = String(row['Start Time'] || row['Mulai'] || '').trim();
        let endTime = String(row['End Time'] || row['Selesai'] || '').trim();

        const lsTime = String(row['LS Time'] || '').trim();
        if (lsTime && lsTime.includes('-')) {
            const parts = lsTime.split('-');
            startTime = parts[0].trim();
            endTime = parts[1].trim();
        }

        let dateValue = row['Date'] || row['Tanggal'] || row['date'] || row['tanggal'] || '';
        // SheetJS might parse date as number, try to handle or just use string
        if (typeof dateValue === 'number' && typeof XLSX.SSF !== 'undefined') {
            try {
                const parsed = XLSX.SSF.parse_date_code(dateValue);
                if (parsed) {
                    dateValue = `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
                }
            } catch(e) {}
        }
        // Basic format check if it's a string, assuming DD/MM/YYYY or DD-MM-YYYY to YYYY-MM-DD
        if (typeof dateValue === 'string') {
            dateValue = dateValue.trim();
            if (dateValue.match(/^\d{2}[\/\-]\d{2}[\/\-]\d{4}$/)) {
                const parts = dateValue.split(/[\/\-]/);
                dateValue = `${parts[2]}-${parts[1]}-${parts[0]}`;
            }
        }

        return {
            date: dateValue,
            studio: String(row['Studio'] || row['studio'] || '').trim(),
            hostName: String(row['Host'] || row['Host Name'] || row['Nama Host'] || '').trim(),
            brand: String(row['Brand'] || row['brand'] || '').trim(),
            platform: String(row['Platform'] || row['Platform Live'] || row['Streaming'] || '').trim(),
            location: String(row['Location'] || row['Lokasi'] || '').trim(),
            startTime: startTime,
            endTime: endTime
        };
    });

    // Append as pending imports. Existing schedules are never replaced, so the
    // global save cannot delete or resurrect records that are already stored.
    const seen = new Set(scheduleData.map(scheduleKey));
    let skipped = 0;
    imported.forEach(row => {
        if (!row.studio && !row.date) return;
        const key = scheduleKey(row);
        if (seen.has(key) || deletedScheduleKeys.has(key)) { skipped++; return; }
        seen.add(key);
        scheduleData.push({ ...row, _pending: true });
    });

    sortScheduleData();
    renderTable();
    updateImportButton();
    btnClear.classList.remove('d-none');
    document.getElementById('btn-add-schedule').classList.remove('d-none');
    if (skipped > 0) console.info(`[Import] Skipped ${skipped} duplicate/deleted row(s).`);

    // Reset input
    fileInput.value = '';
});

// Drop-to-upload: hand the file to the existing change handler above.
const uploadArea = document.getElementById('upload-area');
if (uploadArea) {
    uploadArea.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadArea.classList.add('dragover');
    });
    uploadArea.addEventListener('dragleave', () => uploadArea.classList.remove('dragover'));
    uploadArea.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadArea.classList.remove('dragover');
        if (!e.dataTransfer.files.length) return;
        fileInput.files = e.dataTransfer.files;
        fileInput.dispatchEvent(new Event('change'));
    });
}

// Sort Schedule Data by Date then Start Time
function sortScheduleData() {
    scheduleData.sort((a, b) => {
        const dateA = a.date || '9999-12-31';
        const dateB = b.date || '9999-12-31';
        if (dateA !== dateB) return dateA.localeCompare(dateB);
        
        const timeA = a.startTime || '99:99';
        const timeB = b.startTime || '99:99';
        return timeA.localeCompare(timeB);
    });
}

// ---- Schedule table (read-only) + shared Add/Edit modal ----
function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

// Render read-only table. Values only change through the modal, which writes
// straight to Firestore and updates the matching row in memory.
function renderTable() {
    if (scheduleData.length === 0) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-secondary);">No schedule loaded. Upload an Excel file or add manually.</td></tr>';
        return;
    }

    tbody.innerHTML = '';
    scheduleData.forEach((row, index) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td title="${escapeHtml(row.studio)}">${escapeHtml(row.studio) || '&mdash;'}</td>
            <td title="${escapeHtml(row.hostName)}">${escapeHtml(row.hostName) || '&mdash;'}</td>
            <td title="${escapeHtml(row.brand)}">${escapeHtml(row.brand) || '&mdash;'}</td>
            <td title="${escapeHtml(row.platform)}">${escapeHtml(row.platform) || '&mdash;'}</td>
            <td title="${escapeHtml(row.location)}">${escapeHtml(row.location) || '&mdash;'}</td>
            <td>${escapeHtml(row.date) || '&mdash;'}</td>
            <td>${escapeHtml(row.startTime) || '&mdash;'}</td>
            <td>${escapeHtml(row.endTime) || '&mdash;'}</td>
            <td>
                <div class="ws-actions">
                    <button type="button" class="btn btn-outline-secondary btn-sm" data-action="edit" data-idx="${index}" aria-label="Edit schedule">
                        <i data-lucide="pencil" style="width: 14px; height: 14px;"></i>
                    </button>
                    <button type="button" class="btn btn-outline-danger btn-sm" data-action="delete" data-idx="${index}" aria-label="Delete schedule">
                        <i data-lucide="trash-2" style="width: 14px; height: 14px;"></i>
                    </button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);
    });
    try { lucide.createIcons(); } catch(e) { console.warn(e); }
}

// Delegated row actions survive table re-renders (no stale inline indexes).
tbody.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const index = Number(btn.dataset.idx);
    if (btn.dataset.action === 'edit') openScheduleModal('edit', index);
    else if (btn.dataset.action === 'delete') openDeleteModal(index);
});

// ---- Delete modal (immediate per-record persistence) ----
const deleteDialog = document.getElementById('delete-dialog');
const deleteForm = document.getElementById('form-delete');
const deleteError = document.getElementById('delete-modal-error');
const deleteSummary = document.getElementById('delete-summary');
const btnDeleteConfirm = document.getElementById('btn-delete-confirm');
const btnDeleteCancel = document.getElementById('btn-delete-cancel');
const btnDeleteClose = document.getElementById('btn-delete-close');

let deleteTargetIndex = -1;
let deleteInFlight = false;

function setDeleteError(message) {
    if (!deleteError) return;
    if (!message) { deleteError.textContent = ''; deleteError.classList.add('d-none'); return; }
    deleteError.textContent = message;
    deleteError.classList.remove('d-none');
}

function setDeleting(busy) {
    deleteInFlight = busy;
    if (btnDeleteConfirm) {
        btnDeleteConfirm.disabled = busy;
        btnDeleteConfirm.innerHTML = busy
            ? '<span class="spinner-border spinner-border-sm"></span> Deleting...'
            : '<i data-lucide="trash-2"></i> Delete Schedule';
    }
    if (btnDeleteCancel) btnDeleteCancel.disabled = busy;
    if (btnDeleteClose) btnDeleteClose.disabled = busy;
    if (busy) { try { lucide.createIcons({ root: deleteDialog }); } catch (e) {} }
}

function openDeleteModal(index) {
    const row = scheduleData[index];
    if (!row || !deleteDialog) return;
    deleteTargetIndex = index;
    setDeleteError('');
    if (deleteSummary) {
        deleteSummary.innerHTML = `
            <div><span>Studio</span><b>${escapeHtml(row.studio) || '&mdash;'}</b></div>
            <div><span>Brand</span><b>${escapeHtml(row.brand) || '&mdash;'}</b></div>
            <div><span>Host</span><b>${escapeHtml(row.hostName) || '&mdash;'}</b></div>
            <div><span>Date</span><b>${escapeHtml(row.date) || '&mdash;'}</b></div>
            <div><span>Session Time</span><b>${escapeHtml(row.startTime) || '&mdash;'} &ndash; ${escapeHtml(row.endTime) || '&mdash;'}</b></div>
        `;
    }
    setDeleting(false);
    try { lucide.createIcons({ root: deleteDialog }); } catch (e) { console.warn(e); }
    deleteDialog.showModal();
}

function closeDeleteModal() {
    if (deleteInFlight) return;
    if (deleteDialog) deleteDialog.close();
}

if (deleteForm) {
    deleteForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (deleteInFlight) return;
        const row = scheduleData[deleteTargetIndex];
        if (!row) { deleteDialog.close(); return; }

        setDeleteError('');
        setDeleting(true);
        try {
            if (row.id) {
                await deleteScheduleRecord(row.id);
                // Notify operators; a signal failure must not fail the delete.
                try { await triggerScheduleSignal(adminBranch.value); } catch (signalErr) { console.warn('Schedule signal failed:', signalErr); }
                deletedScheduleKeys.add(scheduleKey(row));
            }
            scheduleData.splice(deleteTargetIndex, 1);
            renderTable();
            btnClear.classList.toggle('d-none', !scheduleData.some(r => r.id));
            updateImportButton();
            deleteDialog.close();
            showToast('Schedule deleted successfully.');
        } catch (err) {
            console.error('Schedule delete failed:', err);
            setDeleteError('Failed to delete schedule. Please try again.');
        } finally {
            setDeleting(false);
            deleteTargetIndex = -1;
        }
    });
}

if (btnDeleteCancel) btnDeleteCancel.addEventListener('click', closeDeleteModal);
if (btnDeleteClose) btnDeleteClose.addEventListener('click', closeDeleteModal);
if (deleteDialog) {
    deleteDialog.addEventListener('cancel', (e) => { if (deleteInFlight) e.preventDefault(); });
}

// ---- Modal editor (shared Add / Edit) ----
const schedDialog = document.getElementById('schedule-dialog');
const schedForm = document.getElementById('form-schedule');
const schedError = document.getElementById('sched-modal-error');
const schedTitle = document.getElementById('sched-modal-title');
const schedSub = document.getElementById('sched-modal-sub');
const btnSchedSubmit = document.getElementById('btn-sched-submit');
const btnSchedCancel = document.getElementById('btn-sched-cancel');
const btnSchedClose = document.getElementById('btn-sched-close');

const schedFields = {
    location: document.getElementById('sched-location'),
    studio: document.getElementById('sched-studio'),
    hostName: document.getElementById('sched-host'),
    brand: document.getElementById('sched-brand'),
    platform: document.getElementById('sched-platform'),
    date: document.getElementById('sched-date'),
    startTime: document.getElementById('sched-start'),
    endTime: document.getElementById('sched-end')
};

let scheduleModalMode = 'add';
let scheduleModalIndex = -1;
let scheduleSaving = false;

function setSchedError(message) {
    if (!schedError) return;
    if (!message) { schedError.textContent = ''; schedError.classList.add('d-none'); return; }
    schedError.textContent = message;
    schedError.classList.remove('d-none');
}

function setScheduleSaving(saving) {
    scheduleSaving = saving;
    if (btnSchedSubmit) {
        btnSchedSubmit.disabled = saving;
        btnSchedSubmit.innerHTML = saving
            ? '<span class="spinner-border spinner-border-sm"></span> Saving...'
            : (scheduleModalMode === 'edit' ? '<i data-lucide="save"></i> Save Changes' : '<i data-lucide="plus"></i> Create Schedule');
    }
    if (btnSchedCancel) btnSchedCancel.disabled = saving;
    if (btnSchedClose) btnSchedClose.disabled = saving;
    if (saving) { try { lucide.createIcons({ root: schedDialog }); } catch(e) {} }
}

function openScheduleModal(mode, index) {
    scheduleModalMode = mode;
    scheduleModalIndex = mode === 'edit' ? index : -1;
    setSchedError('');

    const row = mode === 'edit' ? (scheduleData[index] || {}) : {};
    Object.entries(schedFields).forEach(([field, el]) => {
        if (el) el.value = row[field] || '';
    });

    const branch = adminBranch.value;
    const org = adminOrganization.value;
    if (mode === 'edit') {
        schedTitle.textContent = 'Edit Schedule';
        schedSub.textContent = `${row.studio || 'Studio'} · ${branch}`;
    } else {
        schedTitle.textContent = 'Add Schedule';
        schedSub.textContent = `${branch} · ${org}`;
    }
    setScheduleSaving(false);
    try { lucide.createIcons({ root: schedDialog }); } catch(e) { console.warn(e); }
    if (schedDialog) schedDialog.showModal();
    if (schedFields.studio) schedFields.studio.focus();
}

function closeScheduleModal() {
    if (scheduleSaving) return;
    if (schedDialog) schedDialog.close();
}

function isDuplicateSchedule(record, excludeIndex) {
    const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
    return scheduleData.some((r, i) => {
        if (i === excludeIndex) return false;
        return norm(r.studio) === norm(record.studio)
            && norm(r.date) === norm(record.date)
            && norm(r.startTime) === norm(record.startTime)
            && norm(r.endTime) === norm(record.endTime);
    });
}

if (schedForm) {
    schedForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (scheduleSaving) return;

        const record = {
            id: scheduleModalMode === 'edit' ? scheduleData[scheduleModalIndex]?.id : undefined,
            location: schedFields.location.value.trim(),
            studio: schedFields.studio.value.trim(),
            hostName: schedFields.hostName.value.trim(),
            brand: schedFields.brand.value.trim(),
            platform: schedFields.platform.value.trim(),
            date: schedFields.date.value.trim(),
            startTime: schedFields.startTime.value.trim(),
            endTime: schedFields.endTime.value.trim()
        };

        if (!record.studio || !record.hostName || !record.date || !record.startTime || !record.endTime) {
            setSchedError('Please fill in Studio, Host Name, Date, Start Time, and End Time.');
            return;
        }

        if (isDuplicateSchedule(record, scheduleModalMode === 'edit' ? scheduleModalIndex : -1)) {
            setSchedError(`A schedule for ${record.studio} on ${record.date} (${record.startTime}–${record.endTime}) already exists.`);
            return;
        }

        setSchedError('');
        setScheduleSaving(true);

        try {
            const branch = adminBranch.value;
            const organization = adminOrganization.value;
            const savedId = await saveScheduleRecord(record, branch, organization);

            // Notify operators to refetch; a signal failure must not fail the save.
            try { await triggerScheduleSignal(branch); } catch (signalErr) { console.warn('Schedule signal failed:', signalErr); }

            const savedRow = { ...record, id: savedId };
            if (scheduleModalMode === 'edit') scheduleData[scheduleModalIndex] = savedRow;
            else scheduleData.push(savedRow);

            sortScheduleData();
            renderTable();
            btnClear.classList.toggle('d-none', !scheduleData.some(r => r.id));
            updateImportButton();
            if (schedDialog) schedDialog.close();
            showToast(scheduleModalMode === 'edit' ? 'Schedule updated successfully.' : 'Schedule created successfully.', 'success');
        } catch (err) {
            console.error('Schedule save failed:', err);
            setSchedError('Failed to save schedule. Please try again.');
        } finally {
            setScheduleSaving(false);
        }
    });
}

if (btnSchedCancel) btnSchedCancel.addEventListener('click', closeScheduleModal);
if (btnSchedClose) btnSchedClose.addEventListener('click', closeScheduleModal);
if (schedDialog) {
    schedDialog.addEventListener('cancel', (e) => { if (scheduleSaving) e.preventDefault(); });
}

const btnAddSchedule = document.getElementById('btn-add-schedule');
if (btnAddSchedule) {
    btnAddSchedule.addEventListener('click', () => openScheduleModal('add'));
}

// Subtle toast feedback (success only; failures stay inline in the modal).
function showToast(message, type = 'success') {
    const wrap = document.getElementById('ws-toast-wrap');
    if (!wrap) return;
    const toast = document.createElement('div');
    toast.className = `ws-toast ws-toast-${type}`;
    toast.setAttribute('role', 'status');
    toast.innerHTML = `<i data-lucide="${type === 'success' ? 'check-circle' : 'alert-circle'}"></i><span>${escapeHtml(message)}</span>`;
    wrap.appendChild(toast);
    try { lucide.createIcons({ root: toast }); } catch(e) { console.warn(e); }
    setTimeout(() => {
        toast.classList.add('out');
        setTimeout(() => toast.remove(), 250);
    }, 3200);
}

// Persist only pending Excel imports. Individual add/edit/delete already wrote
// directly, so this must never bulk-replace (and never delete) other documents.
btnSave.addEventListener('click', async () => {
    const pending = pendingImportRows();
    if (pending.length === 0) return;

    const invalid = pending.some(r => !r.studio || !r.hostName || !r.date || !r.startTime || !r.endTime);
    if (invalid) {
        alert('Error: Please ensure every imported row has Studio, Host Name, Date, Start Time, and End Time filled.');
        return;
    }

    const branch = adminBranch.value;
    const organization = adminOrganization.value;
    btnSave.dataset.busy = '1';
    btnSave.disabled = true;
    btnSave.innerHTML = `<span class="spinner-border spinner-border-sm"></span> Saving ${pending.length}...`;

    let saved = 0;
    let failed = 0;
    for (const row of pending) {
        try {
            row.id = await saveScheduleRecord(row, branch, organization);
            delete row._pending;
            saved++;
        } catch (e) {
            failed++;
            console.error('Import save failed for row:', row, e);
        }
    }

    if (saved > 0) {
        try { await triggerScheduleSignal(branch); } catch (e) { console.warn('Schedule signal failed:', e); }
    }

    delete btnSave.dataset.busy;
    sortScheduleData();
    renderTable();
    btnClear.classList.toggle('d-none', !scheduleData.some(r => r.id));
    updateImportButton();
    if (failed === 0) {
        showToast(`${saved} imported schedule(s) saved.`, 'success');
    } else {
        showToast(`${saved} saved, ${failed} failed. Fix and retry.`, 'error');
    }
});

// Clear Database
btnClear.addEventListener('click', async () => {
    const branch = adminBranch.value;
    const organization = adminOrganization.value;
    if (confirm(`Are you sure you want to clear the entire schedule for ${branch} (${organization}) from the cloud?`)) {
        try {
            await uploadSchedule([], branch, organization); // empty array to clear
            // Unsaved imports were never in the cloud; keep them pending.
            scheduleData = scheduleData.filter(r => r._pending);
            renderTable();
            btnClear.classList.add('d-none');
            updateImportButton();
        } catch (e) {
            alert("Error clearing Firebase: " + e.message);
        }
    }
});

// ==========================================
// COMMAND CENTER LOGIC
// ==========================================
const ccBranch = document.getElementById('cc-branch');
const ccGrid = document.getElementById('command-center-grid');

let unsubscribeStatus = null;
let unsubscribeBranchConfig = null;
let currentStatuses = {};
let uptimeInterval = null;

// Grid size = configured count, but never below an ACTIVE studio
// (count drop mid-session keeps running studios visible until they idle)
function effectiveStudioCount(branch) {
    const branchConfig = getBranch(branch);
    let count = branchConfig ? branchConfig.studioCount : 10;
    for (const key of Object.keys(currentStatuses)) {
        if (currentStatuses[key].status !== 'active') continue;
        const m = key.match(/^Studio (\d+)/);
        if (m) count = Math.max(count, parseInt(m[1], 10));
    }
    return count;
}

function initCommandCenter() {
    if (!ccBranch || !ccGrid) return;
    
    // Restore branch from memory if exists
    const savedBranch = localStorage.getItem('orca_admin_branch');
    if (savedBranch) {
        ccBranch.value = savedBranch;
    }
    
    ccBranch.addEventListener('change', () => {
        localStorage.setItem('orca_admin_branch', ccBranch.value);
        builtGridSignature = null; // branch changed → rebuild cards from scratch
        listenToStatus();
    });

    const filterBar = document.getElementById('cc-filter');
    if (filterBar) {
        filterBar.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-filter]');
            if (!btn) return;
            viewFilter = btn.dataset.filter;
            filterBar.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
            applyViewFilter();
        });
    }

    const density = document.getElementById('cc-density');
    if (density) {
        density.addEventListener('change', () => {
            ccGrid.classList.toggle('compact', density.value === 'compact');
        });
    }

    listenToStatus();

    // Cloud studio counts (superadmin) → apply + re-render (signature change rebuilds)
    if (unsubscribeBranchConfig) unsubscribeBranchConfig();
    unsubscribeBranchConfig = subscribeToBranchConfig((cfg) => {
        applyBranchCounts(cfg);
        renderGrid();
    });
    
    // Start uptime ticking
    if (uptimeInterval) clearInterval(uptimeInterval);
    uptimeInterval = setInterval(updateUptimes, 1000);
    
    // NOTE: no 5s re-render interval — the RTDB listener below already fires
    // on every status change, and uptime clocks tick via updateUptimes.
}

function listenToStatus() {
    if (unsubscribeStatus) unsubscribeStatus();
    
    unsubscribeStatus = subscribeToStudioStatus(ccBranch.value, (statuses) => {
        currentStatuses = statuses;
        renderGrid();
    });
}

// ---- Command Center: build-once, diff-update grid ----
// Full innerHTML rebuilds (30 cards + lucide re-scan) on every RTDB event
// made the page heavy. Cards are built once per branch/studio-count, then
// only fields whose values changed are touched.
let builtGridSignature = null;
let gridCards = []; // [{ studio, cell, tile, status, org, brand, host, sched, clock, last }]
let selectedStudio = null;
let viewFilter = 'all';

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function buildGrid() {
    const branch = ccBranch.value;
    const branchConfig = getBranch(branch);
    const numStudios = effectiveStudioCount(branch);
    const suffix = branchConfig ? branchConfig.suffix : '';

    ccGrid.innerHTML = '';
    gridCards = [];
    selectedStudio = null;

    for (let i = 1; i <= numStudios; i++) {
        const cell = document.createElement('div');
        cell.className = 'ws-cell';
        cell.innerHTML = `
            <button type="button" class="ws-tile idle" data-studio="Studio ${i} ${suffix}">
                <span class="ws-tilehead">
                    <span class="ws-tileid"><span>STUDIO</span><b>${String(i).padStart(2, '0')}</b></span>
                    <span class="ws-tileflags">
                        <span class="ws-state"><i class="ws-dot"></i><em>IDLE</em></span>
                        <span class="ws-tileorg"></span>
                    </span>
                </span>
                <span class="ws-tilebrand">-</span>
                <span class="ws-host">-</span>
                <span class="ws-sched"></span>
                <span class="ws-clock uptime-clock" data-time="">--:--</span>
            </button>`;
        const tile = cell.querySelector('.ws-tile');
        tile.addEventListener('click', () => {
            selectedStudio = tile.dataset.studio;
            renderInspector();
        });
        ccGrid.appendChild(cell);

        gridCards.push({
            studio: tile.dataset.studio,
            num: String(i).padStart(2, '0'),
            cell,
            tile,
            status: tile.querySelector('.ws-state em'),
            org: tile.querySelector('.ws-tileorg'),
            brand: tile.querySelector('.ws-tilebrand'),
            host: tile.querySelector('.ws-host'),
            sched: tile.querySelector('.ws-sched'),
            clock: tile.querySelector('.ws-clock'),
            last: {}
        });
    }

    builtGridSignature = `${branch}|${gridCards.length}`;
}

function renderGrid() {
    const branch = ccBranch.value;
    const numStudios = effectiveStudioCount(branch);

    // Rebuild only when branch or studio count changes
    const signature = `${branch}|${numStudios}`;
    if (signature !== builtGridSignature) {
        buildGrid();
    }

    for (const entry of gridCards) {
        const statusData = currentStatuses[entry.studio] || { status: 'idle' };
        const isActive = statusData.status === 'active';

        const next = {
            isActive,
            orgText:    isActive ? (statusData.org || '') : '',
            statusText: isActive ? 'ACTIVE' : 'IDLE',
            brand:      isActive ? (statusData.brand || '-') : '-',
            host:       isActive ? (statusData.host || '-') : '-',
            sched:      isActive && statusData.scheduleTime ? statusData.scheduleTime : '',
            time:       isActive ? String(statusData.updatedAt || '') : ''
        };

        const last = entry.last;
        const changed = (k) => last[k] !== next[k];

        if (changed('isActive')) {
            last.isActive = next.isActive;
            entry.tile.classList.toggle('active', next.isActive);
            entry.tile.classList.toggle('idle', !next.isActive);
        }
        if (changed('orgText')) {
            last.orgText = next.orgText;
            entry.org.textContent = next.orgText;
            entry.org.hidden = !next.orgText;
        }
        if (changed('statusText')) { last.statusText = next.statusText; entry.status.textContent = next.statusText; }
        if (changed('brand'))      { last.brand      = next.brand;      entry.brand.textContent = next.brand; }
        if (changed('host'))       { last.host       = next.host;       entry.host.textContent  = next.host; }
        if (changed('sched'))      { last.sched      = next.sched;      entry.sched.textContent = next.sched; }
        if (changed('time')) {
            last.time = next.time;
            entry.clock.setAttribute('data-time', next.time);
            if (!next.time) entry.clock.textContent = '--:--'; // active → idle: clear stale uptime
        }
    }

    applyViewFilter();
    updateMetrics();
    renderInspector();
    updateUptimes();
}

function applyViewFilter() {
    let shown = 0;
    for (const entry of gridCards) {
        const isActive = entry.tile.classList.contains('active');
        const show = viewFilter === 'all' || (viewFilter === 'active' ? isActive : !isActive);
        entry.cell.hidden = !show;
        if (show) shown++;
    }
    setText('cc-visible', `${shown} of ${gridCards.length} studios shown`);
}

function updateMetrics() {
    const cfg = getBranch(ccBranch.value);
    const capacity = cfg ? cfg.studioCount : 0;
    const active = gridCards.filter(e => e.tile.classList.contains('active')).length;
    const idle = gridCards.length - active;
    // ratio can exceed 100% when active studios outlive a capacity reduction
    const ratio = capacity > 0 ? Math.round((active / capacity) * 100) : 0;

    setText('cc-capacity', capacity);
    setText('cc-active', active);
    setText('cc-idle', idle);
    setText('cc-ratio', `${ratio}%`);
    setText('cc-board-sub', `${ccBranch.value} — ${gridCards.length} studio positions`);

    setText('snap-active', active);
    setText('snap-capacity', capacity);
    setText('snap-pct', `${ratio}%`);
    const bar = document.getElementById('snap-bar');
    if (bar) bar.style.width = `${Math.min(100, Math.max(0, ratio))}%`;
}

function renderInspector() {
    if (!gridCards.length) {
        setText('ins-number', '--');
        return;
    }
    let entry = gridCards.find(e => e.studio === selectedStudio);
    if (!entry) {
        selectedStudio = gridCards[0].studio;
        entry = gridCards[0];
    }
    gridCards.forEach(e => e.tile.classList.toggle('chosen', e === entry));

    const data = currentStatuses[entry.studio] || { status: 'idle' };
    const isActive = data.status === 'active';
    const tag = document.getElementById('ins-status');

    setText('ins-number', entry.num);
    if (tag) {
        tag.textContent = isActive ? 'ACTIVE' : 'IDLE';
        tag.classList.toggle('active', isActive);
    }
    setText('ins-branch', ccBranch.value);
    setText('ins-org', isActive && data.org ? data.org : '—');
    setText('ins-brand', isActive && data.brand ? data.brand : '—');
    setText('ins-host', isActive && data.host ? data.host : '—');
    setText('ins-sched', isActive && data.scheduleTime ? data.scheduleTime : '—');

    const timer = document.getElementById('inspector-timer');
    if (timer) {
        const time = isActive ? String(data.updatedAt || '') : '';
        timer.setAttribute('data-time', time);
        if (!time) timer.textContent = '--:--';
    }
}

function updateUptimes() {
    const clocks = document.querySelectorAll('.uptime-clock');
    const now = new Date().getTime();
    
    clocks.forEach(clock => {
        const startTime = parseInt(clock.getAttribute('data-time'));
        if (!startTime) return;
        
        const diff = Math.max(0, Math.floor((now - startTime) / 1000));
        const h = String(Math.floor(diff / 3600)).padStart(2, '0');
        const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
        const s = String(diff % 60).padStart(2, '0');
        clock.textContent = `${h}:${m}:${s}`;
    });
}

// Start CC
document.addEventListener('DOMContentLoaded', initCommandCenter);
