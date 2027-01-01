// Shared "search or create" group picker: filters a list of existing group
// names as the user types. Used inside the Assign Group modal (groups.js) and
// inline on the create/edit forms (auto-init below).
function initGroupPicker(inputEl, listEl, options) {
    options = options || {};
    var getNames = options.getNames || function () { return []; };

    function render() {
        var query = inputEl.value.trim();
        // fuzzyScore (app.js) as a filter only: the names keep their order,
        // and the input doubles as the new-name field, so a near miss is
        // still offered rather than hidden behind an exact-substring test.
        var names = getNames().filter(function (name) {
            return !query || fuzzyScore(query, name) > 0;
        });

        listEl.innerHTML = '';
        names.forEach(function (name) {
            var item = document.createElement('button');
            item.type = 'button';
            item.className = 'list-group-item list-group-item-action d-flex align-items-center gap-2';
            var icon = document.createElement('span');
            icon.className = 'material-icons-outlined flex-shrink-0';
            icon.style.fontSize = '1rem';
            icon.textContent = 'folder';
            item.appendChild(icon);
            // Long names must truncate, not wrap — the rows have a fixed
            // height, so a second line renders squashed.
            var nameEl = document.createElement('span');
            nameEl.className = 'icon-label text-truncate';
            nameEl.textContent = name;
            item.title = name;
            item.appendChild(nameEl);
            // mousedown preventDefault keeps the input focused so an inline
            // picker's blur handler can't hide the list before the click lands.
            item.addEventListener('mousedown', function (e) { e.preventDefault(); });
            item.addEventListener('click', function () {
                inputEl.value = name;
                if (options.onPick) options.onPick(name);
                render();
            });
            listEl.appendChild(item);
        });

        var focused = document.activeElement === inputEl;
        var visible = names.length > 0 && (!options.hideOnBlur || focused);
        listEl.classList.toggle('d-none', !visible);
    }

    inputEl.addEventListener('input', render);
    if (options.hideOnBlur) {
        inputEl.addEventListener('focus', render);
        inputEl.addEventListener('blur', function () {
            setTimeout(function () { listEl.classList.add('d-none'); }, 100);
        });
    } else {
        render();
    }
    return { render: render };
}

// Auto-init inline pickers (create/edit form Group inputs)
document.querySelectorAll('input[data-group-picker]').forEach(function (inputEl) {
    var listEl = inputEl.parentElement.querySelector('.group-picker-list');
    if (!listEl) return;
    var names = [];
    try { names = JSON.parse(inputEl.dataset.groups || '[]'); } catch (_) { }
    initGroupPicker(inputEl, listEl, {
        getNames: function () { return names; },
        hideOnBlur: true,
        onPick: function () {
            // Choosing a group closes the dropdown and drops focus off the field.
            listEl.classList.add('d-none');
            inputEl.blur();
            // As leaving the field would after typing the name
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
    });
});
