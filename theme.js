// Aplica o tema salvo antes da página aparecer (evita "piscar" claro → escuro)
(function () {
    try {
        var t = localStorage.getItem("laundryhub_theme");
        if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
    } catch (e) { /* armazenamento indisponível */ }
})();
