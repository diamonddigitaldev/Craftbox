// The "restart required" dialog, after a save that a running server only reads
// when it starts. offerRestart() opens it, and runs `onClose` once it's closed.
function offerRestart(onClose) {
    const modalEl = document.getElementById('restartModal');
    // Live state — the server may have stopped since the page was loaded.
    if (!modalEl || isServerStopped()) return;
    if (onClose) modalEl.addEventListener('hidden.bs.modal', onClose, { once: true });
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
}

(function () {
    const modalEl = document.getElementById('restartModal');
    if (!modalEl) return;

    const restartBtn = document.getElementById('restart-now-btn');

    // No backup option here: a backup taken at this point is already too late to
    // undo the change that was just saved. The "Create backup first" box
    // on the save card takes the restore point up front instead.
    if (restartBtn) {
        restartBtn.addEventListener('click', async function () {
            restartBtn.disabled = true;
            restartBtn.innerHTML = '<span class="spinner-border spinner-border-sm"></span> <span class="icon-label">Restarting...</span>';

            bootstrap.Modal.getInstance(modalEl)?.hide();

            const serverId = restartBtn.dataset.serverId;

            var res = await apiFetch('/api/v1/servers/' + serverId + '/restart', {
                method: 'POST',
                body: {}
            });

            restartBtn.disabled = false;
            restartBtn.textContent = 'Restart Now';

            if (!res.ok) {
                showToast((res.data && (res.data.message || res.data.error)) || 'Failed to restart server.', 'danger');
                return;
            }
            // Stay on the page the user was working on — no overlay, no redirect.
            // The nav header's state badge tracks the restart live over the
            // WebSocket, so there is nothing to navigate to.
            showToast((res.data && res.data.message) || 'Server is restarting...', 'success');
        });
    }
})();
