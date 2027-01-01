// Save properties via /api/v1/servers/:id/properties
(function () {
    var form = document.getElementById('properties-form');
    if (!form || !saveCard) return;
    var serverId = form.dataset.serverId;
    var url = '/api/v1/servers/' + serverId + '/properties';
    var fields = form.querySelectorAll('input:not([type="hidden"]), select');

    form.addEventListener('submit', function (e) { e.preventDefault(); });

    saveCard.afterSave = function (results, returnFocus) {
        if (results.some(function (r) { return !r.backedUp; })) offerRestart(returnFocus);
    };
    saveCard.saveBehindBackup = function () {
        return saveProperties(function (body) {
            body.backup = true;
            return saveCard.saveWithBackup(serverId, function () {
                return apiFetch(url, { method: 'POST', body: body });
            }, 'properties', 'Failed to save properties.');
        });
    };
    saveCard.add({
        fields: fields,
        saved: 'Properties saved.',
        // The limits are only hints here, as a server may accept more
        validate: false,
        backup: true,
        save: function () {
            return saveProperties(async function (body) {
                return saveCard.result(await apiFetch(url, { method: 'POST', body: body }), 'Failed to save properties.');
            });
        }
    });

    async function saveProperties(send) {
        var body = {};
        fields.forEach(function (field) {
            body[field.name] = field.type === 'checkbox' ? String(field.checked) : field.value;
        });
        // This endpoint's own flag, never a property
        body.backup = false;
        var result = await send(body);
        if (result.ok && body['server-port']) showServerFacts({ port: body['server-port'] });
        return result;
    }
})();
