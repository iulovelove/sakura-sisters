// Keep the field's value and change event on the host, including in dynamic forms.
customElements.define('house-picker', class extends HTMLElement {
  get options() { return [...this.querySelectorAll('option')]; }
  get selectedOptions() {
    const options = this.options;
    return [options.find(o => o.value === this.choice) ||
      options.find(o => o.defaultSelected) || options[0]].filter(Boolean);
  }
  get value() { return this.selectedOptions[0]?.value ?? ''; }
  set value(v) { this.choice = String(v); this.paint(); }
  paint() {
    const label = this.selectedOptions[0]?.textContent || '';
    this.dataset.label = label;
    this.setAttribute('aria-label', [this.title, label].filter(Boolean).join(' · '));
  }
  connectedCallback() {
    this.tabIndex = 0;
    this.setAttribute('role', 'button');
    this.setAttribute('aria-haspopup', 'dialog');
    this.onclick = () => this.open();
    this.onkeydown = e => {
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault();
        this.open();
      }
    };
    this.paint();
  }
  disconnectedCallback() { this.menu?.close(); }
  open() {
    if (this.menu?.open || !this.options.length) return;
    const menu = this.menu = document.createElement('dialog');
    menu.className = 'house-options';
    menu.setAttribute('aria-label', this.title || '请选择');
    const list = document.createElement('div');
    menu.append(list);
    for (const option of this.options) {
      const item = document.createElement('button');
      item.textContent = option.textContent;
      item.setAttribute('aria-pressed', String(option.value === this.value));
      item.onclick = () => {
        menu.close();
        if (this.value === option.value) return;
        this.value = option.value;
        this.dispatchEvent(new Event('change', { bubbles: true }));
      };
      list.append(item);
    }
    menu.onclick = e => { if (e.target === menu) menu.close(); };
    menu.onclose = () => menu.remove();
    menu.onkeydown = e => {
      e.stopPropagation();
      const items = [...list.children];
      const i = items.indexOf(document.activeElement);
      const index = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
      if (typeof index !== 'number') return;
      e.preventDefault();
      items[(index + items.length) % items.length].focus();
    };
    const rect = this.getBoundingClientRect();
    document.body.append(menu);
    menu.showModal();
    const clamp = (x, max) => Math.max(8, Math.min(x, max - 8));
    const top = rect.bottom + menu.offsetHeight + 14 <= innerHeight
      ? rect.bottom + 6 : rect.top - menu.offsetHeight - 6;
    menu.style.left = clamp(rect.left, innerWidth - menu.offsetWidth) + 'px';
    menu.style.top = clamp(top, innerHeight - menu.offsetHeight) + 'px';
    list.querySelector('[aria-pressed=true]').focus();
  }
});
