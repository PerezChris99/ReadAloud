import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { BookRecord, BookSummary } from "@readaloud/reader-core";

interface ReadAloudDB extends DBSchema {
  books: {
    key: string;
    value: BookSummary;
    indexes: { "by-indexed-at": string; "by-title": string };
  };
  bookData: { key: string; value: BookRecord };
}

let database: Promise<IDBPDatabase<ReadAloudDB>> | undefined;

function toSummary(book: BookRecord): BookSummary {
  return {
    id: book.id, title: book.title, fileName: book.fileName, format: book.format,
    pageCount: book.pageCount, indexedAt: book.indexedAt, status: book.status,
    progress: book.progress, lastSentenceIndex: book.lastSentenceIndex,
    totalCharacters: book.totalCharacters, sentenceCount: book.sentences.length,
  };
}

function getDatabase(): Promise<IDBPDatabase<ReadAloudDB>> {
  if (!database) {
    database = openDB<ReadAloudDB>("readaloud-library", 2, {
      upgrade(db, oldVersion, _newVersion, transaction) {
        if (oldVersion < 1) {
          const store = db.createObjectStore("books", { keyPath: "id" });
          store.createIndex("by-indexed-at", "indexedAt");
          store.createIndex("by-title", "title");
          db.createObjectStore("bookData", { keyPath: "id" });
          return;
        }
        if (oldVersion < 2) {
          db.createObjectStore("bookData", { keyPath: "id" });
          if (!transaction) throw new Error("Library upgrade transaction is unavailable.");
          const summaryStore = transaction.objectStore("books");
          const dataStore = transaction.objectStore("bookData");
          // idb wraps IDBRequest and cursor operations in promises.
          void (async () => {
            let cursor = await summaryStore.openCursor();
            while (cursor) {
              const record = cursor.value as unknown as BookRecord;
              await dataStore.put({ ...record, text: "" });
              await cursor.update(toSummary(record));
              cursor = await cursor.continue();
            }
          })().catch(() => { try { transaction.abort(); } catch { /* already aborted */ } });
        }
      },
    });
  }
  return database;
}

export async function listBooks(): Promise<BookSummary[]> {
  const db = await getDatabase();
  return (await db.getAll("books")).sort((a, b) => b.indexedAt.localeCompare(a.indexedAt));
}

export async function getBook(bookId: string): Promise<BookRecord | null> {
  const db = await getDatabase();
  const tx = db.transaction(["books", "bookData"], "readonly");
  const [record, summary] = await Promise.all([
    tx.objectStore("bookData").get(bookId),
    tx.objectStore("books").get(bookId),
  ]);
  await tx.done;
  if (!record) return null;
  // Reading position lives in the small summary row so playback progress does
  // not require rewriting or returning a potentially huge sentence index.
  return { ...record, lastSentenceIndex: summary?.lastSentenceIndex ?? record.lastSentenceIndex };
}

export async function saveBook(book: BookRecord): Promise<void> {
  const db = await getDatabase();
  const tx = db.transaction(["books", "bookData"], "readwrite");
  await Promise.all([
    tx.objectStore("books").put(toSummary(book)),
    tx.objectStore("bookData").put({ ...book, text: "" }),
  ]);
  await tx.done;
}

export async function updateReadingPosition(bookId: string, sentenceIndex: number): Promise<void> {
  const db = await getDatabase();
  // Only touch the compact summary record on sentence changes. Reading the
  // full bookData object here would deserialize and rewrite every sentence
  // and page preview once per sentence, causing severe long-book I/O churn.
  const tx = db.transaction("books", "readwrite");
  const summaryStore = tx.objectStore("books");
  const summary = await summaryStore.get(bookId);
  if (summary) await summaryStore.put({ ...summary, lastSentenceIndex: Number.isFinite(sentenceIndex) ? Math.max(0, Math.min(Math.floor(sentenceIndex), Math.max(0, summary.sentenceCount - 1))) : 0 });
  await tx.done;
}

export async function removeBook(bookId: string): Promise<void> {
  const db = await getDatabase();
  const tx = db.transaction(["books", "bookData"], "readwrite");
  await Promise.all([tx.objectStore("books").delete(bookId), tx.objectStore("bookData").delete(bookId)]);
  await tx.done;
}
