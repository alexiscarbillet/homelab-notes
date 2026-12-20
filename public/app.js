import { renderMarkdown, toggleTask } from "./markdown.js";

const form = document.querySelector("#note-form");
const titleInput = document.querySelector("#note-title");
const contentInput = document.querySelector("#note-content");
const colorInput = document.querySelector("#note-color");
const tagsInput = document.querySelector("#note-tags");
const formError = document.querySelector("#form-error");
const pageError = document.querySelector("#page-error");
const notesGrid = document.querySelector("#notes-grid");
const emptyState = document.querySelector("#empty-state");
const filters = document.querySelector("#tag-filters");
const trashCount = document.querySelector("#trash-count");
const notesButton = document.querySelector("#show-notes");
const trashButton = document.querySelector("#show-trash");
const previewPane = document.querySelector("#note-preview");
const writeTab = document.querySelector("#tab-write");
const previewTab = document.querySelector("#tab-preview");

let editingId = null;
let currentTag = null;
let showingTrash = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    }
  });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok) {
    throw new Error(body?.error ?? `Request failed (${response.status}).`);
  }
  return body;
}

function setPageError(message = "") {
  pageError.textContent = message;
}

function showPreview(preview) {
  writeTab.setAttribute("aria-selected", String(!preview));
  previewTab.setAttribute("aria-selected", String(preview));
  contentInput.hidden = preview;
  previewPane.hidden = !preview;
  if (preview) {
    const rendered = renderMarkdown(contentInput.value);
    previewPane.replaceChildren(rendered.childNodes.length ? rendered : element("p", "note-preview-empty", "Nothing to preview yet."));
  } else {
    contentInput.focus();
  }
}

function setEditing(note = null) {
  editingId = note?.id ?? null;
  form.reset();
  showPreview(false);
  formError.textContent = "";
  if (note) {
    titleInput.value = note.title;
    contentInput.value = note.content;
    colorInput.value = note.color;
    tagsInput.value = note.tags.join(", ");
  }
  document.querySelector("#editor-eyebrow").textContent = note ? "Edit note" : "New note";
  document.querySelector("#editor-title").textContent = note ? "Make it yours" : "What’s on your mind?";
  form.querySelector('button[type="submit"]').textContent = note ? "Save changes" : "Save note";
  form.hidden = false;
  titleInput.focus();
}

function closeEditor() {
  form.hidden = true;
  editingId = null;
  form.reset();
  showPreview(false);
  formError.textContent = "";
}

function makeTagButton(tag, active) {
  const button = element("button", "filter-chip", tag);
  button.type = "button";
  button.setAttribute("aria-pressed", String(active));
  button.addEventListener("click", () => {
    currentTag = tag === "All notes" ? null : tag;
    refresh();
  });
  return button;
}

async function renderFilters() {
  filters.replaceChildren();
  if (showingTrash) {
    return;
  }
  filters.append(makeTagButton("All notes", currentTag === null));
  const { tags } = await request("/api/tags");
  for (const tag of tags) {
    filters.append(makeTagButton(tag.name, currentTag === tag.name));
  }
}

function makeAction(label, className, handler) {
  const button = element("button", `note-action ${className}`.trim(), label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

function renderNote(note) {
  const card = element("article", `note-card color-${note.color}`);
  const heading = element("h3", "", note.title);
  const content = element("div", "note-content markdown");
  content.append(renderMarkdown(note.content, { interactive: !showingTrash }));
  content.addEventListener("change", async (event) => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") {
      return;
    }
    box.disabled = true;
    try {
      const updated = toggleTask(note.content, Number(box.dataset.taskIndex));
      await request(`/api/notes/${encodeURIComponent(note.id)}`, {
        method: "PUT",
        body: JSON.stringify({ title: note.title, content: updated, color: note.color, tags: note.tags })
      });
      note.content = updated;
      box.setAttribute("aria-label", box.checked ? "Done: untick" : "To do: tick");
    } catch (error) {
      box.checked = !box.checked;
      setPageError(error.message);
    } finally {
      box.disabled = false;
    }
  });
  const tags = element("div", "note-tags");
  for (const tag of note.tags) {
    tags.append(element("span", "note-tag", tag));
  }
  const actions = element("div", "note-actions");

  card.append(heading, content, tags);
  if (showingTrash) {
    const deletedAt = new Date(note.deletedAt);
    const expiresAt = new Date(deletedAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    const meta = element("p", "note-meta", `Removed ${deletedAt.toLocaleDateString()} · expires ${expiresAt.toLocaleDateString()}`);
    actions.append(makeAction("Restore", "", async () => {
      try {
        await request(`/api/trash/${encodeURIComponent(note.id)}/restore`, { method: "POST" });
        await refresh();
      } catch (error) {
        setPageError(error.message);
      }
    }));
    card.append(meta);
  } else {
    const updatedAt = new Date(note.updatedAt);
    const meta = element("p", "note-meta", `Updated ${updatedAt.toLocaleDateString()}`);
    actions.append(
      makeAction("Edit", "", () => setEditing(note)),
      makeAction("Move to trash", "note-action-danger", async () => {
        try {
          await request(`/api/notes/${encodeURIComponent(note.id)}`, { method: "DELETE" });
          if (editingId === note.id) {
            closeEditor();
          }
          await refresh();
        } catch (error) {
          setPageError(error.message);
        }
      })
    );
    card.append(meta);
  }
  card.append(actions);
  return card;
}

async function refresh() {
  setPageError();
  notesButton.setAttribute("aria-pressed", String(!showingTrash));
  trashButton.setAttribute("aria-pressed", String(showingTrash));
  document.querySelector("#page-title").textContent = showingTrash ? "Your trash" : "Your notes";
  document.querySelector("#page-copy").textContent = showingTrash
    ? "Deleted notes stay here for seven days, so you can bring them back."
    : "Keep ideas, reminders, and the little things you don't want to forget.";
  document.querySelector("#board-title").textContent = showingTrash
    ? "Recently deleted"
    : currentTag ?? "All notes";
  document.querySelector("#new-note").hidden = showingTrash;
  document.querySelector("#empty-new-note").hidden = showingTrash;
  document.querySelector("#empty-title").textContent = showingTrash
    ? "Nothing in the trash."
    : "A blank page is full of possibility.";
  document.querySelector("#empty-copy").textContent = showingTrash
    ? "Deleted notes appear here for seven days."
    : "Create your first note and it’ll show up here.";

  try {
    const endpoint = showingTrash
      ? "/api/trash"
      : `/api/notes${currentTag ? `?tag=${encodeURIComponent(currentTag)}` : ""}`;
    const [{ notes }, { notes: trash }] = await Promise.all([
      request(endpoint),
      request("/api/trash")
    ]);
    trashCount.textContent = String(trash.length);
    notesGrid.replaceChildren(...notes.map(renderNote));
    document.querySelector("#board-count").textContent = `${notes.length} ${notes.length === 1 ? "note" : "notes"}`;
    emptyState.hidden = notes.length !== 0;
    await renderFilters();
  } catch (error) {
    setPageError(error.message);
    notesGrid.replaceChildren();
    emptyState.hidden = true;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  formError.textContent = "";
  const payload = {
    title: titleInput.value,
    content: contentInput.value,
    color: colorInput.value,
    tags: tagsInput.value.split(",").map((tag) => tag.trim()).filter(Boolean)
  };
  try {
    const path = editingId
      ? `/api/notes/${encodeURIComponent(editingId)}`
      : "/api/notes";
    await request(path, {
      method: editingId ? "PUT" : "POST",
      body: JSON.stringify(payload)
    });
    closeEditor();
    currentTag = null;
    await refresh();
  } catch (error) {
    formError.textContent = error.message;
  }
});

document.querySelector("#new-note").addEventListener("click", () => setEditing());
document.querySelector("#empty-new-note").addEventListener("click", () => setEditing());
document.querySelector("#close-editor").addEventListener("click", closeEditor);
document.querySelector("#cancel-editor").addEventListener("click", closeEditor);
writeTab.addEventListener("click", () => showPreview(false));
previewTab.addEventListener("click", () => showPreview(true));
notesButton.addEventListener("click", () => {
  showingTrash = false;
  currentTag = null;
  closeEditor();
  refresh();
});
trashButton.addEventListener("click", () => {
  showingTrash = true;
  currentTag = null;
  closeEditor();
  refresh();
});

refresh();
