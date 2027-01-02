// File editor: Tab adds spaces, and the save card saves the file
(function () {
    var editor = document.getElementById('file-editor');
    var form = document.getElementById('editor-form');
    if (!editor || !form) return;

    // Escape lets the next Tab leave the editor, or the keyboard couldn't get
    // out of it. Shift+Tab always does.
    var leaving = false;
    editor.addEventListener('blur', function () { leaving = false; });

    // Tab key inserts 4 spaces instead of moving focus
    editor.addEventListener('keydown', function (e) {
        if (e.key === 'Tab' && !e.shiftKey && !leaving) {
            e.preventDefault();
            var start = editor.selectionStart;
            var end = editor.selectionEnd;
            editor.value = editor.value.substring(0, start) + '    ' + editor.value.substring(end);
            editor.selectionStart = editor.selectionEnd = start + 4;
            saveCard.check();
        }
        if (e.key !== 'Shift') leaving = e.key === 'Escape';
    });

    saveCard.add({
        fields: [editor],
        saved: 'File saved.',
        save: async function () {
            return saveCard.result(await apiFetch('/api/v1/servers/' + form.dataset.serverId + '/edit-file', {
                method: 'POST',
                body: { filePath: form.elements.filePath.value, content: editor.value }
            }), 'Failed to save file.');
        }
    });
})();
