// =====================================================================
// Rx Cloud - uploader (loaded after app.js; replaces uploadFilesReal)
//
// Fixes in this version of the uploader:
//  - Dragging a FOLDER in failed: the browser hands the folder over as one
//    empty "file". Dropped folders are now walked with webkitGetAsEntry().
//  - Folders with more than 500 files failed with "Too many files" (one
//    request). Files are now sent in batches with one combined progress bar.
//  - Empty sub-folders were skipped; they are now created too.
//  - Files/folders can be dropped anywhere on the drive page.
// =====================================================================

const UPLOAD_BATCH_FILES = 100;                  // server accepts up to 500
const UPLOAD_BATCH_BYTES = 256 * 1024 * 1024;    // keep each request reasonable
let uploadInProgress = false;

// Relative path to send for a file ("Folder/sub/file.txt" or "file.txt").
function uploadPathOf(file) {
    return file.rxRelativePath || file.webkitRelativePath || file.name;
}

// --- Reading dropped folders ---------------------------------------------
function readEntryFiles(entry, prefix, out, dirs) {
    return new Promise((resolve) => {
        if (entry.isFile) {
            entry.file(file => {
                try { file.rxRelativePath = prefix + file.name; } catch (e) {}
                out.push(file);
                resolve();
            }, () => resolve());
            return;
        }
        if (!entry.isDirectory) return resolve();
        const dirPath = prefix + entry.name;
        dirs.push(dirPath);
        const reader = entry.createReader();
        const all = [];
        // readEntries returns at most ~100 entries per call; keep reading.
        const readBatch = () => reader.readEntries(async (entries) => {
            if (!entries.length) {
                for (const child of all) await readEntryFiles(child, dirPath + '/', out, dirs);
                return resolve();
            }
            all.push(...entries);
            readBatch();
        }, () => resolve());
        readBatch();
    });
}

async function filesFromDataTransfer(dt) {
    const files = [];
    const dirs = [];
    const items = dt && dt.items ? Array.from(dt.items) : [];
    const entries = items
        .filter(it => it.kind === 'file')
        .map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
    if (entries.length && entries.every(Boolean)) {
        for (const entry of entries) await readEntryFiles(entry, '', files, dirs);
    } else if (dt && dt.files) {
        // Old browsers: plain files only (folders show up as size-0 entries).
        Array.from(dt.files).forEach(f => { if (f.size > 0 || f.type) files.push(f); });
    }
    return { files, dirs };
}

// --- Creating empty folders ----------------------------------------------
async function ensureFolders(basePath, dirPaths) {
    // Parents first; "already exists" answers are fine.
    const sorted = Array.from(new Set(dirPaths)).sort((a, b) => a.split('/').length - b.split('/').length);
    for (const rel of sorted) {
        const parts = rel.split('/');
        const name = parts.pop();
        const parent = parts.length ? (basePath === '/' ? '/' : basePath + '/') + parts.join('/') : basePath;
        try {
            await apiFetch('/api/files/mkdir', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ currentPath: parent, folderName: name })
            });
        } catch (e) {}
    }
}

// --- Batched upload -------------------------------------------------------
function makeBatches(files) {
    const batches = [];
    let current = [];
    let bytes = 0;
    for (const f of files) {
        if (current.length && (current.length >= UPLOAD_BATCH_FILES || bytes + f.size > UPLOAD_BATCH_BYTES)) {
            batches.push(current);
            current = [];
            bytes = 0;
        }
        current.push(f);
        bytes += f.size;
    }
    if (current.length) batches.push(current);
    return batches;
}

function sendBatch(batch, targetPath, onProgress) {
    return new Promise((resolve) => {
        const formData = new FormData();
        formData.append('path', targetPath);
        batch.forEach(f => formData.append('files', f, uploadPathOf(f)));
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/files/upload?path=' + encodeURIComponent(targetPath), true);
        if (authToken) xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
        xhr.onload = () => {
            let error = null;
            if (xhr.status !== 200) {
                error = 'Upload failed';
                try { error = JSON.parse(xhr.responseText).error || error; } catch (e) {}
            }
            resolve({ status: xhr.status, error });
        };
        xhr.onerror = () => resolve({ status: 0, error: 'Connection to the server was lost' });
        xhr.send(formData);
    });
}

/* Previous uploader core (one progress bar only), replaced below by the
   version with the detailed progress panel.
// uploadFilesReal(files, extraDirs) - files may come from <input>, a folder
// picker (webkitRelativePath) or a drop (rxRelativePath).
uploadFilesReal = async function (fileList, extraDirs) {
    const files = Array.from(fileList || []);
    if (!files.length && !(extraDirs && extraDirs.length)) return;
    if (uploadInProgress) { showToast('Please wait for the current upload to finish'); return; }

    // Client-side size check (same rule as before).
    if (globalServerConfig && globalServerConfig.maxUploadMB > 0) {
        const maxBytes = globalServerConfig.maxUploadMB * 1024 * 1024;
        const tooBig = files.find(f => f.size > maxBytes);
        if (tooBig) {
            const sz = (tooBig.size / (1024 * 1024)).toFixed(1);
            rxAlert({ title: 'File too large', text: `"${tooBig.name}" (${sz} MB) is over the upload limit of ${globalServerConfig.maxUploadMB} MB per file.`, icon: 'error' });
            return;
        }
    }

    const targetPath = currentPath;
    const progressContainer = document.getElementById('upload-progress-container');
    const progressBar = document.getElementById('upload-bar');
    const progressText = document.getElementById('upload-percentage');
    const statusText = document.getElementById('upload-status-text');
    const modalOpen = !document.getElementById('uploadModal').classList.contains('hidden');
    if (!modalOpen) openUploadModal();
    progressContainer.classList.remove('hidden');

    uploadInProgress = true;
    const totalBytes = files.reduce((s, f) => s + f.size, 0) || 1;
    let doneBytes = 0;
    let uploaded = 0;
    const errors = [];

    // Folder structure first, so empty sub-folders exist too.
    const dirs = new Set(extraDirs || []);
    files.forEach(f => {
        const parts = uploadPathOf(f).split('/');
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    });
    if (dirs.size) {
        statusText.innerText = `Creating ${dirs.size} folder(s)...`;
        await ensureFolders(targetPath, Array.from(dirs));
    }

    const batches = makeBatches(files);
    for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        const batchBytes = batch.reduce((s, f) => s + f.size, 0);
        statusText.innerText = batches.length > 1
            ? `Uploading ${uploaded + 1}-${uploaded + batch.length} of ${files.length} files...`
            : `Uploading ${files.length} file(s)...`;
        const result = await sendBatch(batch, targetPath, (loaded) => {
            const pct = Math.min(100, Math.round(((doneBytes + loaded) / totalBytes) * 100));
            progressBar.style.width = pct + '%';
            progressText.innerText = pct + '%';
        });
        if (result.status === 401) { uploadInProgress = false; handleLogout(); return; }
        if (result.error) {
            errors.push(result.error);
            // Stop on errors that will repeat for every batch.
            if (result.status === 403 || result.status === 0 || /quota/i.test(result.error)) break;
        } else {
            uploaded += batch.length;
        }
        doneBytes += batchBytes;
    }

    uploadInProgress = false;
    progressContainer.classList.add('hidden');
    progressBar.style.width = '0%';
    progressText.innerText = '0%';

    if (errors.length) {
        rxAlert({
            title: uploaded ? 'Upload partly finished' : 'Upload failed',
            text: `${uploaded} of ${files.length} file(s) uploaded. ${errors[0]}`,
            icon: uploaded ? 'warning' : 'error'
        });
    } else {
        showToast(files.length ? `${files.length} file(s) uploaded` : 'Folder created');
        setTimeout(closeUploadModal, 400);
    }
    if (currentPath === targetPath) loadDirectory(currentPath);
};
*/

// --- Detailed progress panel -------------------------------------------------
// Counts (total / uploaded / remaining / failed), bytes, speed, elapsed time,
// time left, the file being sent and a list showing the state of every file.
const UPLOAD_LIST_MAX = 1500;   // rows drawn in the list; the rest are summarised

function upFmtTime(sec) {
    if (!isFinite(sec) || sec < 0) return '-';
    sec = Math.round(sec);
    if (sec < 60) return sec + 's';
    const m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return `${m}m ${s}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const UP_ICONS = {
    wait: '<i data-lucide="clock" class="w-3.5 h-3.5 text-gray-300"></i>',
    send: '<i data-lucide="loader-2" class="w-3.5 h-3.5 text-blue-600 animate-spin"></i>',
    done: '<i data-lucide="check-circle-2" class="w-3.5 h-3.5 text-green-600"></i>',
    fail: '<i data-lucide="x-circle" class="w-3.5 h-3.5 text-red-500"></i>'
};

function createUploadTracker(files) {
    const el = id => document.getElementById(id);
    const details = el('upload-details');
    const list = el('up-file-list');
    const shown = files.slice(0, UPLOAD_LIST_MAX);
    list.innerHTML = shown.map((f, i) => `
        <div data-up-row="${i}" class="flex items-center gap-2 px-3 py-1.5">
            <span data-up-icon class="shrink-0 flex">${UP_ICONS.wait}</span>
            <span class="flex-1 min-w-0 truncate text-gray-700" title="${escHtml(uploadPathOf(f))}">${escHtml(uploadPathOf(f))}</span>
            <span data-up-note class="shrink-0 text-[10px] text-gray-400 tabular-nums">${formatBytes(f.size)}</span>
        </div>`).join('') +
        (files.length > shown.length ? `<div class="px-3 py-1.5 text-[11px] text-gray-400">+ ${files.length - shown.length} more file(s)</div>` : '');
    details.classList.toggle('hidden', !files.length);
    if (window.lucide) lucide.createIcons();

    const state = new Array(files.length).fill('wait');
    const rows = Array.from(list.querySelectorAll('[data-up-row]'));
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    const t0 = Date.now();
    let sentBytes = 0, done = 0, failed = 0, current = '';
    let samples = [{ t: t0, b: 0 }];   // recent points for a steady speed reading

    function setState(i, s, note) {
        const row = rows[i];
        const changed = state[i] !== s;
        state[i] = s;
        if (!row) return;
        if (changed) row.querySelector('[data-up-icon]').innerHTML = UP_ICONS[s];
        if (note !== undefined) {
            const n = row.querySelector('[data-up-note]');
            n.textContent = note;
            n.className = 'shrink-0 text-[10px] tabular-nums ' + (s === 'fail' ? 'text-red-500' : 'text-gray-400');
        }
        if (changed) {
            if (s === 'send') row.scrollIntoView({ block: 'nearest' });
            if (window.lucide) lucide.createIcons();
        }
    }

    function render(final) {
        const now = Date.now();
        const elapsed = (now - t0) / 1000;
        samples.push({ t: now, b: sentBytes });
        samples = samples.filter(p => now - p.t <= 5000);
        const first = samples[0];
        const speed = now > first.t ? (sentBytes - first.b) / ((now - first.t) / 1000) : 0;
        const avg = elapsed > 0 ? sentBytes / elapsed : 0;
        el('up-stat-total').textContent = files.length;
        el('up-stat-done').textContent = done;
        el('up-stat-left').textContent = Math.max(0, files.length - done - failed);
        el('up-stat-failed').textContent = failed;
        el('up-bytes').textContent = `${formatBytes(sentBytes)} / ${formatBytes(totalBytes)}`;
        el('up-elapsed').textContent = upFmtTime(elapsed);
        if (final) {
            el('up-speed').textContent = avg > 0 ? formatBytes(avg) + '/s avg' : '-';
            el('up-eta').textContent = 'Done';
            el('up-current').textContent = failed
                ? `Finished with ${failed} failed file(s) in ${upFmtTime(elapsed)}`
                : `All ${done} file(s) uploaded in ${upFmtTime(elapsed)}`;
        } else {
            el('up-speed').textContent = speed > 0 ? formatBytes(speed) + '/s' : '-';
            const rate = speed > 0 ? speed : avg;
            el('up-eta').textContent = rate > 0 ? upFmtTime((totalBytes - sentBytes) / rate) : '-';
            el('up-current').textContent = current ? 'Uploading: ' + current : '';
        }
    }

    render(false);
    const timer = setInterval(() => render(false), 1000);
    return {
        totalBytes,
        // A batch is sent as one request with its files in order, so the
        // bytes sent so far tell which file is on the wire.
        batchProgress(batch, startIndex, loaded) {
            let off = 0;
            batch.forEach((f, k) => {
                const i = startIndex + k;
                if (state[i] === 'wait' || state[i] === 'send') {
                    if (loaded >= off && (loaded < off + f.size || f.size === 0)) {
                        current = uploadPathOf(f);
                        setState(i, 'send', f.size ? Math.min(99, Math.floor(((loaded - off) / f.size) * 100)) + '%' : undefined);
                    } else if (loaded >= off + f.size) {
                        setState(i, 'send', '100%');
                    }
                }
                off += f.size;
            });
        },
        setSent(bytes) { sentBytes = bytes; },
        batchDone(batch, startIndex, error) {
            batch.forEach((f, k) => {
                if (error) { failed++; setState(startIndex + k, 'fail', 'Failed'); }
                else { done++; setState(startIndex + k, 'done', formatBytes(f.size)); }
            });
            render(false);
        },
        // Files never sent because the upload stopped early.
        skipRest(fromIndex) {
            for (let i = fromIndex; i < files.length; i++) { failed++; setState(i, 'fail', 'Not sent'); }
        },
        finish() { clearInterval(timer); current = ''; render(true); }
    };
}

// Same flow as the previous core, with the detailed panel added.
uploadFilesReal = async function (fileList, extraDirs) {
    const files = Array.from(fileList || []);
    if (!files.length && !(extraDirs && extraDirs.length)) return;
    if (uploadInProgress) { showToast('Please wait for the current upload to finish'); return; }

    if (globalServerConfig && globalServerConfig.maxUploadMB > 0) {
        const maxBytes = globalServerConfig.maxUploadMB * 1024 * 1024;
        const tooBig = files.find(f => f.size > maxBytes);
        if (tooBig) {
            const sz = (tooBig.size / (1024 * 1024)).toFixed(1);
            rxAlert({ title: 'File too large', text: `"${tooBig.name}" (${sz} MB) is over the upload limit of ${globalServerConfig.maxUploadMB} MB per file.`, icon: 'error' });
            return;
        }
    }

    const targetPath = currentPath;
    const progressContainer = document.getElementById('upload-progress-container');
    const progressBar = document.getElementById('upload-bar');
    const progressText = document.getElementById('upload-percentage');
    const statusText = document.getElementById('upload-status-text');
    const modalOpen = !document.getElementById('uploadModal').classList.contains('hidden');
    if (!modalOpen) openUploadModal();
    progressContainer.classList.remove('hidden');
    progressBar.classList.remove('bg-green-600', 'bg-amber-500');
    // The 300ms CSS transition restarted on every progress event and lagged far behind.
    progressBar.style.transition = 'width 120ms linear';
    progressBar.style.width = '0%';
    progressText.innerText = '0%';

    uploadInProgress = true;
    const tracker = createUploadTracker(files);
    const totalBytes = tracker.totalBytes || 1;
    let doneBytes = 0;
    let uploaded = 0;
    let sentIndex = 0;
    const errors = [];

    try {
        const dirs = new Set(extraDirs || []);
        files.forEach(f => {
            const parts = uploadPathOf(f).split('/');
            for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
        });
        if (dirs.size) {
            statusText.innerText = `Creating ${dirs.size} folder(s)...`;
            await ensureFolders(targetPath, Array.from(dirs));
        }

        const batches = makeBatches(files);
        for (let i = 0; i < batches.length; i++) {
            const batch = batches[i];
            const start = sentIndex;
            const batchBytes = batch.reduce((s, f) => s + f.size, 0);
            statusText.innerText = `Uploading files ${start + 1}-${start + batch.length} of ${files.length}...`;
            const result = await sendBatch(batch, targetPath, (loaded) => {
                const sent = Math.min(totalBytes, doneBytes + loaded);
                const pct = Math.min(100, Math.round((sent / totalBytes) * 100));
                progressBar.style.width = pct + '%';
                progressText.innerText = pct + '%';
                tracker.setSent(sent);
                tracker.batchProgress(batch, start, loaded);
            });
            if (result.status === 401) { uploadInProgress = false; handleLogout(); return; }
            sentIndex += batch.length;
            doneBytes += batchBytes;
            tracker.setSent(Math.min(totalBytes, doneBytes));
            tracker.batchDone(batch, start, result.error);
            if (result.error) {
                errors.push(result.error);
                // Stop on errors that will repeat for every batch.
                if (result.status === 403 || result.status === 0 || /quota/i.test(result.error)) {
                    tracker.skipRest(sentIndex);
                    break;
                }
            } else {
                uploaded += batch.length;
            }
        }
    } finally {
        tracker.finish();
    }

    uploadInProgress = false;
    const failed = files.length - uploaded;
    statusText.innerText = failed ? `${uploaded} of ${files.length} file(s) uploaded, ${failed} failed` : (files.length ? `${files.length} file(s) uploaded` : 'Folder created');
    progressText.innerText = failed ? '' : '100%';
    progressBar.style.width = '100%';
    progressBar.classList.add(failed ? 'bg-amber-500' : 'bg-green-600');

    if (errors.length) {
        rxAlert({
            title: uploaded ? 'Upload partly finished' : 'Upload failed',
            text: `${uploaded} of ${files.length} file(s) uploaded. ${errors[0]}`,
            icon: uploaded ? 'warning' : 'error'
        });
    } else {
        showToast(files.length ? `${files.length} file(s) uploaded` : 'Folder created');
        // The summary stays on screen for bulk uploads; a single file still closes by itself.
        if (files.length <= 1) setTimeout(closeUploadModal, 600);
    }
    if (currentPath === targetPath) loadDirectory(currentPath);
};

// An exception mid-upload used to leave uploadInProgress stuck at true, after
// which every upload (e.g. Select Folder) was refused with only a small toast.
// Always release the flag, and say clearly what went wrong.
const uploadFilesCore = uploadFilesReal;
uploadFilesReal = async function (fileList, extraDirs) {
    if (uploadInProgress) {
        rxAlert({ title: 'Upload already running', text: 'Please wait for the current upload to finish, then try again.', icon: 'info' });
        return;
    }
    const count = fileList ? fileList.length : 0;
    if (!count && !(extraDirs && extraDirs.length)) {
        rxAlert({ title: 'Nothing to upload', text: 'The selected folder has no files the browser could read.', icon: 'warning' });
        return;
    }
    try {
        await uploadFilesCore(fileList, extraDirs);
    } catch (err) {
        console.error('Upload failed', err);
        rxAlert({ title: 'Upload failed', text: (err && err.message) || 'Unexpected error during upload', icon: 'error' });
    } finally {
        uploadInProgress = false;
        // const pc = document.getElementById('upload-progress-container');
        // if (pc) pc.classList.add('hidden');   // the finished summary now stays visible
    }
};

// --- Drop handling --------------------------------------------------------
async function handleUploadDrop(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    document.body.classList.remove('rx-dragging');
    if (currentTab !== 'drive' || !authToken) return;
    const { files, dirs } = await filesFromDataTransfer(e.dataTransfer);
    if (!files.length && !dirs.length) return;
    uploadFilesReal(files, dirs);
}

function isFileDrag(e) {
    return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
}

(function setupUploadDrop() {
    // The modal's drop zone: replace its old handler (it sent folders as files).
    const zone = document.getElementById('drop-zone');
    if (zone) zone.addEventListener('drop', handleUploadDrop, true);

    // Anywhere on the drive page. Internal drags (moving items between
    // folders) carry no "Files" type and are left alone.
    let depth = 0;
    document.addEventListener('dragenter', (e) => {
        if (!isFileDrag(e) || currentTab !== 'drive' || !authToken) return;
        depth++;
        document.body.classList.add('rx-dragging');
    });
    document.addEventListener('dragleave', (e) => {
        if (!isFileDrag(e)) return;
        depth = Math.max(0, depth - 1);
        if (!depth) document.body.classList.remove('rx-dragging');
    });
    document.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
    document.addEventListener('drop', (e) => {
        depth = 0;
        if (!isFileDrag(e)) return;
        if (e.target.closest && e.target.closest('#drop-zone')) return; // handled above
        handleUploadDrop(e);
    });
})();

// Re-opening the upload window during an upload must not hide its progress;
// opening it afterwards starts with a clean panel.
const openUploadModalBase = openUploadModal;
openUploadModal = function () {
    openUploadModalBase();
    if (uploadInProgress) {
        document.getElementById('upload-progress-container').classList.remove('hidden');
    } else {
        const d = document.getElementById('upload-details');
        if (d) d.classList.add('hidden');
    }
};
