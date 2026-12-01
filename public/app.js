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

function setEditing(note = null) {
  editingId = note?.id ?? null;
  form.reset();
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
  const content = element("p", "note-content", note.content || " ");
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
    card.insertBefore(meta, actions);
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
    card.insertBefore(meta, actions);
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
