import { useState, useRef, useEffect, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import 'pdfjs-dist/web/pdf_viewer.css';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

const API_ORIGIN = 'http://127.0.0.1:8000';
const API_BASE = `${API_ORIGIN}/api`;

async function desktopFetch(url, options = {}) {
  const token = await window.electron.getDesktopSession();
  if (!token) throw new Error('The Lipi AI backend did not start. Restart Lipi AI and try again.');
  return fetch(url, { ...options, headers: { ...options.headers, 'X-Lipi-Session': token } });
}

import { getTruncatedTitle } from './utils/helpers.js';
import { getFriendlyErrorMessage } from './utils/errorHandling.js';
import { PdfThumbnail } from './components/PdfThumbnail.jsx';
import { PdfPageRender } from './components/PdfPageRender.jsx';
import { StartupGuide } from './components/StartupGuide.jsx';
import lipiLogo from './icon.png';

function App() {
  const [isAppLoading, setIsAppLoading] = useState(true);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [hasGeminiKey, setHasGeminiKey] = useState(false);
  const geminiKeyInput = useRef(null);
  const [pdfFile, setPdfFile] = useState(null);
  const [pdfDoc, setPdfDoc] = useState(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInputValue, setPageInputValue] = useState('1');
  const [thumbnails, setThumbnails] = useState([]);

  // View state: 'home' or 'reader'
  const [currentView, setCurrentView] = useState('home');
  const [homeTab, setHomeTab] = useState('documents'); // 'documents' | 'settings'

  // Recently accessed files (persisted in localStorage)
  const [recentFiles, setRecentFiles] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('lipi-ai-recent') || localStorage.getItem('wikibuddy-recent') || '[]');
    } catch { return []; }
  });

  // Theme state: default light mode as requested in screenshot, toggleable
  const [theme, setTheme] = useState(() => localStorage.getItem('app-theme') || 'light');

  const [inputValue, setInputValue] = useState('');
  const [toast, setToast] = useState(null);

  useEffect(() => {
    if (!window.electron?.getUpdateStatus) return undefined;
    let active = true;
    window.electron.getUpdateStatus().then(info => { if (active) setUpdateInfo(info); }).catch(() => {});
    const unsubscribe = window.electron.onUpdateStatus(info => {
      setUpdateInfo(info);
      if (info.status === 'ready') setToast({
        type: 'info', message: `Lipi AI ${info.version} is ready to install when you quit.`,
      });
    });
    return () => { active = false; unsubscribe(); };
  }, []);

  // Search by Keyword States
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searchMatchIndex, setSearchMatchIndex] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  const searchInputRef = useRef(null);

  const viewportRef = useRef(null);
  const pagesListRef = useRef(null);
  const messagesEndRef = useRef(null);
  const fileInputRef = useRef(null);
  const isProgrammaticScrollRef = useRef(false);
  const zoomCleanup = useRef(null);

  const [copilotWidth, setCopilotWidth] = useState(320);
  const [isPagesSidebarOpen, setIsPagesSidebarOpen] = useState(true);
  const [isFileDropdownOpen, setIsFileDropdownOpen] = useState(false);
  const [isCopilotOpen, setIsCopilotOpen] = useState(true);
  const [modelMode, setModelMode] = useState(() => localStorage.getItem('model-mode') || 'ollama'); // 'ollama' | 'gemini'
  const [ollamaAvailable, setOllamaAvailable] = useState(true); // optimistic default
  const [ollamaModelsPresent, setOllamaModelsPresent] = useState(true);
  const [showStartupGuide, setShowStartupGuide] = useState(() => !localStorage.getItem('lipi-ai-onboarded'));
  const [extractorMode, setExtractorMode] = useState(() => localStorage.getItem('extractor-mode') || 'pymupdf');
  const textareaRef = useRef(null);

  const [isWarmingUp, setIsWarmingUp] = useState(true);
  const [warmupState, setWarmupState] = useState({
    chroma: 'pending',
    embed_model: 'pending',
    chat_model: 'pending',
    is_complete: false,
    is_warming_up: true,
  });

  // Auto-resize textarea height as user types
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      const scrollHeight = textareaRef.current.scrollHeight;
      textareaRef.current.style.height = `${Math.min(scrollHeight, 160)}px`;
      
      const isSingleLineOrEmpty = !inputValue || (!inputValue.includes('\n') && scrollHeight < 36);
      if (isSingleLineOrEmpty) {
        textareaRef.current.style.overflowY = 'hidden';
      } else {
        textareaRef.current.style.overflowY = 'auto';
      }
    }
  }, [inputValue]);

  // Background AI engine warmup status poller (non-blocking for PDF reader)
  useEffect(() => {
    let active = true;
    let attempts = 0;
    const MAX_WARMUP_ATTEMPTS = 40;
    const pollWarmup = async () => {
      try {
        const res = await desktopFetch(`${API_BASE}/warmup-status`);
        if (res.ok && active) {
          const data = await res.json();
          setWarmupState(data);
          if (data.is_complete || !data.is_warming_up) {
            setIsWarmingUp(false);
            return;
          }
        }
      } catch (_) {
        // Backend not ready yet
      }
      attempts += 1;
      if (attempts >= MAX_WARMUP_ATTEMPTS) {
        if (active) {
          setIsWarmingUp(false);
          setWarmupState(prev => ({ ...prev, is_warming_up: false, is_complete: true, chroma: 'skipped' }));
        }
        return;
      }
      if (active) setTimeout(pollWarmup, 600);
    };

    pollWarmup();
    return () => {
      active = false;
    };
  }, []);

  // App initialization & backend healthcheck + immediate PDF load from Explorer
  useEffect(() => {
    let active = true;
    let retries = 0;
    const MAX_RETRIES = 120; // Allow up to 48 seconds for a cold backend start.

    const checkBackend = async () => {
      try {
        const res = await fetch(`${API_ORIGIN}/`);
        const identity = res.ok ? await res.json() : null;
        if (res.ok && identity?.app === 'lipi-ai-desktop' && active && await window.electron.getDesktopSession()) {
          // Immediately unblock app loading so PDF is viewable
          setIsAppLoading(false);

          // Load settings from persistent backend storage
          try {
            const settingsRes = await desktopFetch(`${API_BASE}/settings`);
            if (settingsRes.ok) {
              const settings = await settingsRes.json();


              if (settings.lipi_ai_onboarded !== undefined) {
                setShowStartupGuide(!settings.lipi_ai_onboarded);
                localStorage.setItem('lipi-ai-onboarded', settings.lipi_ai_onboarded ? 'true' : 'false');
              }
              if (settings.model_mode) {
                setModelMode(settings.model_mode);
                localStorage.setItem('model-mode', settings.model_mode);
              }
              setHasGeminiKey(settings.has_gemini_key);
              const legacyKey = localStorage.getItem('gemini-api-key');
              if (legacyKey && !settings.has_gemini_key) {
                await saveAppSettings({ gemini_api_key: legacyKey });
              }
              localStorage.removeItem('gemini-api-key');
              if (settings.extractor_mode) {
                setExtractorMode(settings.extractor_mode);
                localStorage.setItem('extractor-mode', settings.extractor_mode);
              }
            }
          } catch (err) {
            console.error('[React] Failed to load settings from backend:', err);
          }

          // Check Ollama availability after backend is ready
          try {
            const statusRes = await desktopFetch(`${API_BASE}/status`);
            if (statusRes.ok) {
              const status = await statusRes.json();
              setOllamaAvailable(status.ollama_available);
              setOllamaModelsPresent(status.required_models_present);
              if (!status.ollama_available) {
                if (!localStorage.getItem('model-mode')) {
                  setModelMode('gemini');
                  localStorage.setItem('model-mode', 'gemini');
                }
              }
            }
          } catch (_) { /* status check failure is non-fatal */ }

          // Check if Lipi AI was launched with a PDF file from Windows Explorer
          if (window.electron) {
            try {
              const filePath = await window.electron.getOpenFileArg();
              if (filePath) {
                console.log('[React] App started with local PDF argument:', filePath);
                const fileInfo = await window.electron.readPdfFile(filePath);
                if (fileInfo && fileInfo.data) {
                  const file = new File([fileInfo.data], fileInfo.filename, { type: 'application/pdf' });
                  await openPdf(file, undefined, {
                    mode: localStorage.getItem('model-mode') || 'ollama',
                    extractor: localStorage.getItem('extractor-mode') || 'pymupdf'
                  });
                }
              }
            } catch (err) {
              showToast('Could not open the startup PDF.', 'error');
            }
          }
          return;
        }
      } catch (e) {
        // Backend not ready yet
      }

      if (!active) return;

      retries += 1;
      if (retries >= MAX_RETRIES) {
        setIsAppLoading(false);
        showToast(
          'The Lipi AI backend did not start. Restart Lipi AI and try again.',
          'error'
        );
        return;
      }

      setTimeout(checkBackend, 400); // Poll every 400ms
    };

    checkBackend();

    return () => {
      active = false;
    };
  }, []);
  
  // Dynamic scale states
  const [zoomFactor, setZoomFactor] = useState(1.0);
  const [containerWidth, setContainerWidth] = useState(0);
  const [calculatedScale, setCalculatedScale] = useState(1.0);

  const isResizingRef = useRef(false);

  // Multi-document states
  const [openDocuments, setOpenDocuments] = useState([]);
  const [activeDocumentId, setActiveDocumentId] = useState(null);
  const isSwitchingTabRef = useRef(false);
  const chatRequests = useRef(new Map());
  const activeDoc = openDocuments.find(doc => doc.id === activeDocumentId);
  const messages = activeDoc?.messages || [];
  const isLoading = Boolean(activeDoc?.isLoading);
  const isIngested = Boolean(activeDoc?.isIngested);

  const updateDocument = (id, update) => {
    setOpenDocuments(documents => documents.map(doc => doc.id === id ? { ...doc, ...update(doc) } : doc));
  };


  // Synchronize the openDocuments list with the active document's local states
  useEffect(() => {
    if (!activeDocumentId || isSwitchingTabRef.current) return;
    setOpenDocuments(prev => prev.map(doc => {
      if (doc.id === activeDocumentId) {
        return {
          ...doc,
          pdfFile,
          pdfDoc,
          numPages,
          currentPage,
          zoomFactor,
          searchQuery,
          searchResults,
          searchMatchIndex,
        };
      }
      return doc;
    }));
  }, [
    activeDocumentId,
    pdfFile,
    pdfDoc,
    numPages,
    currentPage,
    zoomFactor,
    searchQuery,
    searchResults,
    searchMatchIndex,
  ]);

  const switchToDocument = (docId) => {
    const targetDoc = openDocuments.find(d => d.id === docId);
    if (!targetDoc) return;

    isSwitchingTabRef.current = true;
    
    setPdfFile(targetDoc.pdfFile);
    setPdfDoc(targetDoc.pdfDoc);
    setNumPages(targetDoc.numPages);
    setCurrentPage(targetDoc.currentPage);
    setPageInputValue(targetDoc.currentPage.toString());



    setZoomFactor(targetDoc.zoomFactor || 1.0);
    setSearchQuery(targetDoc.searchQuery || '');
    setSearchResults(targetDoc.searchResults || []);
    setSearchMatchIndex(targetDoc.searchMatchIndex || 0);
    setActiveDocumentId(docId);
    setInputValue('');

    setTimeout(() => {
      isSwitchingTabRef.current = false;
    }, 50);
  };

  const closeDocument = (docId) => {
    const index = openDocuments.findIndex(d => d.id === docId);
    if (index === -1) return;

    chatRequests.current.get(docId)?.abort();
    const updatedDocs = openDocuments.filter(d => d.id !== docId);
    setOpenDocuments(updatedDocs);

    if (activeDocumentId === docId) {
      if (updatedDocs.length > 0) {
        const nextActiveIndex = Math.min(index, updatedDocs.length - 1);
        const nextDocId = updatedDocs[nextActiveIndex].id;
        const targetDoc = updatedDocs[nextActiveIndex];
        
        isSwitchingTabRef.current = true;
        setPdfFile(targetDoc.pdfFile);
        setPdfDoc(targetDoc.pdfDoc);
        setNumPages(targetDoc.numPages);
        setCurrentPage(targetDoc.currentPage);
        setPageInputValue(targetDoc.currentPage.toString());



        setZoomFactor(targetDoc.zoomFactor || 1.0);
        setSearchQuery(targetDoc.searchQuery || '');
        setSearchResults(targetDoc.searchResults || []);
        setSearchMatchIndex(targetDoc.searchMatchIndex || 0);
        setActiveDocumentId(nextDocId);
        
        setTimeout(() => {
          isSwitchingTabRef.current = false;
        }, 50);
      } else {
        setActiveDocumentId(null);
        setPdfFile(null);
        setPdfDoc(null);
        setNumPages(0);
        setCurrentPage(1);



        setCurrentView('home');
      }
    }
  };

  // Synchronize theme attribute on body/documentElement
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('app-theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => (prev === 'light' ? 'dark' : 'light'));
  };

  const handleClearAllData = async () => {
    if (!window.confirm("Are you sure you want to clear all app data? This will permanently delete all uploaded documents, embeddings, and chat history.")) {
      return;
    }
    try {
      const response = await desktopFetch(`${API_BASE}/clear-data`, {
        method: 'POST',
      });
      if (!response.ok) {
        const problem = await response.json();
        throw new Error(problem.detail || 'Failed to clear data on the server.');
      }

      for (const request of chatRequests.current.values()) request.abort();
      // Reset frontend states and navigate to home
      setOpenDocuments([]);
      setActiveDocumentId(null);
      setPdfFile(null);
      setPdfDoc(null);
      setNumPages(0);
      setCurrentPage(1);



      setRecentFiles([]);
      setCurrentView('home'); // Fix #21: ensure we leave the reader view after clear
      localStorage.removeItem('lipi-ai-recent');
      localStorage.removeItem('wikibuddy-recent');

      showToast("All application data has been successfully cleared.", "success");
    } catch (err) {
      showToast(`Error clearing data: ${err.message}`, "error");
    }
  };

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (!e.target.closest('.dropdown-container')) {
        setIsFileDropdownOpen(false);
      }
    };
    document.addEventListener('click', handleOutsideClick);
    return () => document.removeEventListener('click', handleOutsideClick);
  }, []);

  const handleMouseMove = (e) => {
    if (!isResizingRef.current) return;
    const newWidth = window.innerWidth - e.clientX;
    if (newWidth > 240 && newWidth < 600) {
      setCopilotWidth(newWidth);
    }
  };

  const stopResizing = () => {
    isResizingRef.current = false;
    document.removeEventListener('mousemove', handleMouseMove);
    document.removeEventListener('mouseup', stopResizing);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
  };

  const startResizing = () => {
    isResizingRef.current = true;
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', stopResizing);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'ew-resize';
  };

  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', stopResizing);
    };
  }, []);

  // Ctrl+F Keyboard Shortcut for Keyword Search
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setIsSearchOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    if (isSearchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 100);
    }
  }, [isSearchOpen]);

  // Smooth, non-jittery ResizeObserver with 60ms debounce for scaling
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;

    let timer;
    const observer = new ResizeObserver(entries => {
      for (let entry of entries) {
        if (entry.contentRect) {
          clearTimeout(timer);
          timer = setTimeout(() => {
            setContainerWidth(entry.contentRect.width);
          }, 60);
        }
      }
    });

    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [isPagesSidebarOpen, isCopilotOpen]);

  // Auto scroll chat
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Sync page input value with currentPage state
  useEffect(() => {
    setPageInputValue(currentPage.toString());
  }, [currentPage]);

  // Smoothly center active thumbnail in left sidebar as user scrolls through pages
  useEffect(() => {
    if (!currentPage || !pagesListRef.current) return;
    const thumbElement = document.getElementById(`thumb-page-${currentPage}`);
    const container = pagesListRef.current;
    if (thumbElement && container) {
      const containerRect = container.getBoundingClientRect();
      const thumbRect = thumbElement.getBoundingClientRect();
      const relativeTop = thumbRect.top - containerRect.top;
      
      const targetScrollTop = container.scrollTop + relativeTop - (containerRect.height / 2) + (thumbRect.height / 2);
      
      container.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'smooth'
      });
    }
  }, [currentPage]);

  // Callback when a page scrolls into view during manual user scrolling
  const handlePageVisible = useCallback((pageNum) => {
    if (isProgrammaticScrollRef.current || zoomCleanup.current) return;
    setCurrentPage(pageNum);
  }, []);

  const changeZoom = next => {
    if (next === zoomFactor) return;
    const viewport = viewportRef.current;
    const page = document.getElementById(`pdf-page-${currentPage}`);
    if (!viewport || !page?.offsetHeight) {
      setZoomFactor(next);
      return;
    }
    zoomCleanup.current?.();
    const top = viewport.getBoundingClientRect().top;
    const pageTop = page.getBoundingClientRect().top;
    const offset = (top - pageTop) / page.offsetHeight;
    let timer;
    const restore = () => {
      const relativeTop = page.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      viewport.scrollTop += relativeTop + offset * page.offsetHeight;
    };
    const observer = new ResizeObserver(() => {
      restore();
      clearTimeout(timer);
      timer = setTimeout(() => { restore(); zoomCleanup.current?.(); }, 240);
    });
    for (const candidate of viewport.children) {
      observer.observe(candidate);
      if (candidate === page) break;
    }
    zoomCleanup.current = () => {
      clearTimeout(timer);
      observer.disconnect();
      zoomCleanup.current = null;
    };
    setZoomFactor(next);
  };

  useEffect(() => () => zoomCleanup.current?.(), [activeDocumentId, currentView]);

  // Scroll main viewport to a specific page on click or page input
  const jumpToPage = (pageNum) => {
    if (pageNum < 1 || pageNum > numPages) return;
    
    isProgrammaticScrollRef.current = true;
    setCurrentPage(pageNum);

    const pageElement = document.getElementById(`pdf-page-${pageNum}`);
    const viewport = viewportRef.current;

    if (pageElement && viewport) {
      const viewportRect = viewport.getBoundingClientRect();
      const pageRect = pageElement.getBoundingClientRect();
      const relativeTop = pageRect.top - viewportRect.top;
      const targetScrollTop = viewport.scrollTop + relativeTop - 12;

      viewport.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'auto'
      });

      setTimeout(() => {
        isProgrammaticScrollRef.current = false;
      }, 700);
    } else {
      isProgrammaticScrollRef.current = false;
    }
  };

  // Perform Keyword Search across PDF pages — processes pages in concurrent
  // batches of 10 to avoid blocking the UI on large documents.
  const performSearch = async (query) => {
    if (!pdfDoc || !query.trim()) {
      setSearchResults([]);
      setSearchMatchIndex(0);
      return;
    }

    setIsSearching(true);
    const searchLower = query.toLowerCase().trim();
    const allMatches = [];
    const BATCH_SIZE = 10;

    try {
      const totalPages = pdfDoc.numPages;

      for (let batchStart = 1; batchStart <= totalPages; batchStart += BATCH_SIZE) {
        const batchEnd = Math.min(batchStart + BATCH_SIZE - 1, totalPages);
        const pageNums = [];
        for (let p = batchStart; p <= batchEnd; p++) pageNums.push(p);

        // Process each batch concurrently
        const batchResults = await Promise.all(
          pageNums.map(async (pageNum) => {
            const page = await pdfDoc.getPage(pageNum);
            const textContent = await page.getTextContent();
            const pageMatches = [];
            for (const item of textContent.items) {
              if (!item.str) continue;
              const itemStrLower = item.str.toLowerCase();
              let startIndex = 0;
              while (true) {
                const matchIndex = itemStrLower.indexOf(searchLower, startIndex);
                if (matchIndex === -1) break;
                pageMatches.push({ page: pageNum });
                startIndex = matchIndex + searchLower.length;
              }
            }
            return pageMatches;
          })
        );

        for (const pageMatches of batchResults) {
          allMatches.push(...pageMatches);
        }
      }

      // Assign sequential match numbers
      const matches = allMatches.map((m, i) => ({ ...m, matchNumber: i + 1 }));

      setSearchResults(matches);
      if (matches.length > 0) {
        setSearchMatchIndex(0);
        jumpToPage(matches[0].page);
        showToast(`Found ${matches.length} match(es) for "${query}"`, "info");
      } else {
        setSearchMatchIndex(0);
        showToast(`No matches found for "${query}"`, "info");
      }
    } catch (err) {
      console.error("Search error:", err);
    } finally {
      setIsSearching(false);
    }
  };

  const handleNextMatch = () => {
    if (searchResults.length === 0) return;
    const nextIdx = (searchMatchIndex + 1) % searchResults.length;
    setSearchMatchIndex(nextIdx);
    jumpToPage(searchResults[nextIdx].page);
  };

  const handlePrevMatch = () => {
    if (searchResults.length === 0) return;
    const prevIdx = (searchMatchIndex - 1 + searchResults.length) % searchResults.length;
    setSearchMatchIndex(prevIdx);
    jumpToPage(searchResults[prevIdx].page);
  };

  // Auto-hide toast notification
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), toast.type === 'error' ? 7000 : 3000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  const saveAppSettings = async (fields) => {
    const payload = {
      lipi_ai_onboarded: localStorage.getItem('lipi-ai-onboarded') === 'true',
      model_mode: localStorage.getItem('model-mode') || 'ollama',
      extractor_mode: localStorage.getItem('extractor-mode') || 'pymupdf',
      ...fields
    };
    const response = await desktopFetch(`${API_BASE}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('Could not save settings.');
    setHasGeminiKey((await response.json()).has_gemini_key);
  };

  const showToast = (message, type = 'info') => {
    setToast({ message, type });
  };

  // Generate Thumbnails list when pdfDoc changes
  useEffect(() => {
    if (!pdfDoc) {
      setThumbnails([]);
      return;
    }

    const generateThumbnails = async () => {
      const thumbs = [];
      const total = pdfDoc.numPages;
      for (let i = 1; i <= total; i++) {
        thumbs.push(i);
      }
      setThumbnails(thumbs);
    };

    generateThumbnails();
  }, [pdfDoc]);

  const triggerIngestion = async (file, id, storageId, options = {}) => {
    const mode = options.mode || modelMode;
    const extractor = options.extractor || extractorMode;
    updateDocument(id, () => ({
      isLoading: true,
      isIngested: false,
      messages: [{ role: 'assistant', content: 'Indexing document for AI Copilot…', isIngesting: true }],
    }));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 300_000);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('extractor', extractor);
      form.append('mode', mode);
      if (storageId) form.append('document_id', storageId);
      const response = await desktopFetch(`${API_BASE}/upload`, {
        method: 'POST', signal: controller.signal, body: form,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'Ingestion failed.');
      updateDocument(id, () => ({
        storageId: data.document_id,
        isLoading: false,
        isIngested: true,
        messages: [{
          role: 'assistant',
          content: `**Ingestion Complete!** (${data.chunks_created} vectors ready)\n\nAsk a question about this PDF.`,
        }],
      }));
      setRecentFiles(previous => {
        const updated = [{ documentId: data.document_id, filename: file.name, size: file.size, timestamp: Date.now() },
          ...previous.filter(entry => (entry.documentId || entry.filename) !== data.document_id)].slice(0, 12);
        localStorage.setItem('lipi-ai-recent', JSON.stringify(updated));
        return updated;
      });
    } catch (error) {
      updateDocument(id, () => ({
        isLoading: false,
        messages: [{ role: 'assistant', content: getFriendlyErrorMessage(error, 'ingest'), isError: true }],
      }));
    } finally {
      clearTimeout(timeout);
    }
  };

  const handleOpenPdf = () => fileInputRef.current?.click();

  const openPdf = async (file, storageId, options) => {
    if (!file) return;
    try {
      if (!/\.pdf$/i.test(file.name)) throw new Error('Choose a PDF document.');
      const document = await pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      const id = storageId || crypto.randomUUID();
      setOpenDocuments(previous => [...previous, {
        id, storageId, filename: file.name, pdfFile: file.name, pdfDoc: document,
        numPages: document.numPages, currentPage: 1, messages: [], isLoading: false,
        isIngested: false, zoomFactor: 1, searchQuery: '', searchResults: [], searchMatchIndex: 0,
      }]);
      setActiveDocumentId(id);
      setPdfFile(file.name);
      setPdfDoc(document);
      setNumPages(document.numPages);
      setCurrentPage(1);
      setPageInputValue('1');
      setZoomFactor(1);
      setSearchQuery('');
      setSearchResults([]);
      setSearchMatchIndex(0);
      setInputValue('');
      setCurrentView('reader');
      triggerIngestion(file, id, storageId, options);
    } catch (error) {
      showToast(`Could not open PDF. ${error.message}`, 'error');
    }
  };

  const openRecentFile = async entry => {
    const storageId = entry.documentId || entry.filename;
    const existing = openDocuments.find(doc => doc.storageId === storageId);
    if (existing) {
      switchToDocument(existing.id);
      setCurrentView('reader');
      return;
    }
    try {
      const response = await desktopFetch(`${API_BASE}/pdf/${encodeURIComponent(storageId)}`);
      if (!response.ok) throw new Error('The stored PDF is unavailable.');
      await openPdf(new File([await response.blob()], entry.filename, { type: 'application/pdf' }), storageId);
    } catch (error) {
      showToast(error.message, 'error');
    }
  };

  const handleFileChange = event => {
    const file = event.target.files[0];
    event.target.value = '';
    openPdf(file);
  };

  const handleSendMessage = async (customMessage = null) => {
    const doc = activeDoc;
    const question = customMessage || inputValue.trim();
    if (!question || !doc?.isIngested || doc.isLoading || chatRequests.current.has(doc.id)) return;
    const controller = new AbortController();
    chatRequests.current.set(doc.id, controller);
    const timeout = setTimeout(() => controller.abort(), 90_000);
    const replyId = crypto.randomUUID();
    const updateReply = fields => updateDocument(doc.id, current => ({
      messages: current.messages.map(message => message.id === replyId ? { ...message, ...fields } : message),
    }));
    if (!customMessage) setInputValue('');
    updateDocument(doc.id, current => ({
      isLoading: true,
      messages: [
        ...current.messages.filter(message => !message.isError),
        { role: 'user', content: question },
        { role: 'assistant', content: '', isStreaming: true, id: replyId },
      ],
    }));
    try {
      const history = doc.messages.filter(message => !message.isIngesting && !message.isError)
        .slice(-12).map(message => [message.role, message.content]);
      const response = await desktopFetch(`${API_BASE}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ message: question, chat_history: history, filename: doc.storageId, mode: modelMode }),
      });
      if (!response.ok) throw new Error((await response.json()).detail || 'Chat request failed.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let answer = '';
      let completed = false;
      while (!completed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const packet = JSON.parse(line.slice(6));
          if (packet.error) throw new Error(packet.error);
          if (packet.chunk) {
            answer += packet.chunk;
            updateReply({ content: answer });
          }
          if (packet.done) completed = true;
        }
      }
      if (!completed) throw new Error('The reply ended before it completed.');
      updateReply({ isStreaming: false, verifiedCitations: modelMode === 'ollama' });
    } catch (error) {
      updateReply({ content: getFriendlyErrorMessage(error, 'chat'), isStreaming: false, isError: true,
        rawError: error.message, retryMessage: question });
    } finally {
      clearTimeout(timeout);
      chatRequests.current.delete(doc.id);
      updateDocument(doc.id, () => ({ isLoading: false }));
    }
  };

  const runQuickAction = (action) => {
    if (!isIngested) {
      showToast("Please wait for document ingestion to finish.", "error");
      return;
    }
    const prompts = {
      explain: "Explain the key concepts and overview of this document.",
      summarize: "Provide a clear, detailed summary of the main points.",
      analyze: "Analyze the core findings, methodology, and conclusions.",
      find: "Highlight key terms, definitions, and data points."
    };
    handleSendMessage(prompts[action]);
  };

  const handlePageInputChange = (e) => {
    setPageInputValue(e.target.value);
  };

  const handlePageInputSubmit = (e) => {
    if (e.key === 'Enter') {
      const p = parseInt(pageInputValue, 10);
      if (!isNaN(p) && p >= 1 && p <= numPages) {
        jumpToPage(p);
      } else {
        setPageInputValue(currentPage.toString());
      }
    }
  };

  return (
    <div className="app-container">
      {isAppLoading && (
        <div className="startup-loader-overlay" style={{ position: 'fixed', zIndex: 9999 }}>
          <div className="startup-loader-card">
            <div className="circular-spinner"></div>
            <h3>Launching Lipi AI...</h3>
            <p>Connecting to local FastAPI server and initializing workspace</p>
          </div>
        </div>
      )}
      {/* Hidden file input */}
      <input 
        type="file" 
        ref={fileInputRef} 
        style={{ display: 'none' }} 
        accept="application/pdf"
        onChange={handleFileChange}
      />

      {/* ---- TOP HEADER BAR ---- */}
      <header className="top-header">
        {/* Top Left: Hamburger menu + Document title + Keyword Search Toggle */}
        <div className="header-left">
          {currentView !== 'home' && (
            <button 
              className="menu-toggle-btn" 
              onClick={() => setIsPagesSidebarOpen(!isPagesSidebarOpen)}
              title="Toggle Pages Navigation"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="3" y1="12" x2="21" y2="12"></line>
                <line x1="3" y1="6" x2="21" y2="6"></line>
                <line x1="3" y1="18" x2="21" y2="18"></line>
              </svg>
            </button>
          )}
          
          {currentView === 'home' ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '8px' }}>
              <img src={lipiLogo} alt="Lipi AI Logo" style={{ width: '22px', height: '22px', borderRadius: '4px' }} />
              <span className="doc-title" style={{ fontSize: '18px', fontWeight: '700', color: 'var(--text-primary)' }}>
                Lipi AI
              </span>
            </div>
          ) : !isSearchOpen ? (
            <div className="dropdown-container">
              <div className="doc-title-container">
                <span className="doc-title" title={pdfFile || "Northstar Annual Review 2025.pdf"} onClick={() => setIsFileDropdownOpen(!isFileDropdownOpen)} style={{ cursor: 'pointer' }}>
                  {getTruncatedTitle(pdfFile || "Northstar Annual Review 2025.pdf", 24)}
                </span>
                <button 
                  className="header-icon-btn"
                  onClick={() => setIsSearchOpen(true)}
                  title="Search by Keyword (Ctrl+F)"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="8"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                  </svg>
                </button>
              </div>
              {isFileDropdownOpen && (
                <div className="dropdown-menu">
                  <button className="dropdown-item" onClick={() => { handleOpenPdf(); setIsFileDropdownOpen(false); }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{marginRight: '6px'}}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg> Open New PDF Document
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="header-search-bar">
              <input 
                ref={searchInputRef}
                type="text" 
                className="search-input"
                placeholder="Search keywords..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    if (searchResults.length > 0) handleNextMatch();
                    else performSearch(searchQuery);
                  }
                }}
              />
              <button className="search-action-btn" onClick={() => performSearch(searchQuery)} title="Search">
                {isSearching ? "..." : (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="8"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                  </svg>
                )}
              </button>
              {searchResults.length > 0 && (
                <div className="search-nav-controls">
                  <span className="search-count-badge" title={`Match ${searchMatchIndex + 1} of ${searchResults.length} (Page ${searchResults[searchMatchIndex]?.page})`}>
                    {searchMatchIndex + 1}/{searchResults.length}
                  </span>
                  <button className="search-nav-btn" onClick={handlePrevMatch} title="Previous Match">⟨</button>
                  <button className="search-nav-btn" onClick={handleNextMatch} title="Next Match">⟩</button>
                </div>
              )}
              <button className="search-close-btn" onClick={() => { setIsSearchOpen(false); setSearchResults([]); setSearchQuery(''); }} title="Close Search">
                ✕
              </button>
            </div>
          )}
        </div>
 
        {/* Top Center: Page Number Indicator (< 1 / 3 >) */}
        <div className="header-center">
          {currentView === 'reader' && (
            <div className="page-indicator-pill">
              <button 
                className="page-nav-btn" 
                onClick={() => jumpToPage(currentPage - 1)}
                disabled={currentPage <= 1 || !pdfDoc}
                title="Previous Page"
              >
                ⟨
              </button>
              <div className="page-number-display">
                <input 
                  type="text" 
                  className="page-input"
                  value={pageInputValue}
                  onChange={handlePageInputChange}
                  aria-label="Page number" onKeyDown={handlePageInputSubmit}
                  disabled={!pdfDoc}
                />
                <span className="page-total">/ {numPages || 1}</span>
              </div>
              <button 
                className="page-nav-btn" 
                onClick={() => jumpToPage(currentPage + 1)}
                disabled={currentPage >= numPages || !pdfDoc}
                title="Next Page"
              >
                ⟩
              </button>
            </div>
          )}
        </div>

        {/* Top Right: Zoom controls, Theme toggle, Action Button */}
        <div className="header-right">
          {currentView === 'reader' && (
            <div className="zoom-controls">
              <button className="zoom-btn" onClick={() => changeZoom(Math.max(0.4, zoomFactor - 0.1))} title="Zoom Out">-</button>
              <button className="zoom-text" onClick={() => changeZoom(1)} title="Reset to Fit Width" style={{ cursor: 'pointer' }}>
                {Math.round(calculatedScale * 100)}%
              </button>
              <button className="zoom-btn" onClick={() => changeZoom(Math.min(2.5, zoomFactor + 0.1))} title="Zoom In">+</button>
            </div>
          )}

          <button 
            className="theme-toggle-btn" 
            onClick={toggleTheme}
            title={theme === 'light' ? "Switch to Dark Mode" : "Switch to Light Mode"}
          >
            {theme === 'light' ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="5"></circle>
                <line x1="12" y1="1" x2="12" y2="3"></line>
                <line x1="12" y1="21" x2="12" y2="23"></line>
                <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line>
                <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line>
                <line x1="1" y1="12" x2="3" y2="12"></line>
                <line x1="21" y1="12" x2="23" y2="12"></line>
                <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line>
                <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>
              </svg>
            )}
          </button>

          <button className="primary-btn" onClick={handleOpenPdf}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            Open Document
          </button>

          <button 
            className={`header-icon-btn ${isCopilotOpen ? 'active' : ''}`}
            onClick={() => setIsCopilotOpen(!isCopilotOpen)}
            title="Toggle AI Copilot Sidebar"
            style={{ color: isCopilotOpen ? 'var(--accent-red)' : 'var(--text-secondary)' }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
            </svg>
          </button>

          {/* Home button */}
          <button
            className={`header-icon-btn ${currentView === 'home' ? 'active' : ''}`}
            onClick={() => setCurrentView('home')}
            title="Home — Recently Accessed Files"
            style={{ color: currentView === 'home' ? 'var(--accent-red)' : 'var(--text-secondary)' }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
              <polyline points="9 22 9 12 15 12 15 22"></polyline>
            </svg>
          </button>
        </div>
      </header>

      {/* ---- TABS BAR ---- */}
      {openDocuments.length > 0 && (
        <div className="tabs-bar">
          <div className="tabs-container">
            {openDocuments.map((doc) => (
              <div 
                key={doc.id} 
                className={`tab-item ${currentView !== 'home' && doc.id === activeDocumentId ? 'active' : ''}`}
              >
                <button type="button" className="tab-title" title={doc.filename}
                  aria-pressed={currentView === 'reader' && doc.id === activeDocumentId}
                  onClick={() => { switchToDocument(doc.id); setCurrentView('reader'); }}>
                  {getTruncatedTitle(doc.filename, 20)}
                </button>
                {doc.isLoading && (
                  <span className="tab-loading-spinner" />
                )}
                <button 
                  className="tab-close-btn" aria-label={`Close ${doc.filename}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeDocument(doc.id);
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <button className="tabs-add-btn" onClick={handleOpenPdf} title="Open another document">
            +
          </button>
        </div>
      )}

      {/* ---- HOME VIEW ---- */}
      {currentView === 'home' && (
        <div className="home-view">
          {/* Home Tab Switcher */}
          <div className="home-tabs">
            <button 
              className={`home-tab-btn ${homeTab === 'documents' ? 'active' : ''}`}
              onClick={() => setHomeTab('documents')}
            >
              Documents
            </button>
            <button 
              className={`home-tab-btn ${homeTab === 'settings' ? 'active' : ''}`}
              onClick={() => setHomeTab('settings')}
            >
              Settings
            </button>
          </div>

          {homeTab === 'documents' && (
            <>
              {/* Upload Drop Zone */}
              <button type="button" className="home-upload-zone" onClick={handleOpenPdf}
                onDragOver={event => event.preventDefault()}
                onDrop={event => { event.preventDefault(); openPdf(event.dataTransfer.files[0]); }}>
                <div className="home-upload-icon">
                  <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                    <polyline points="14 2 14 8 20 8"></polyline>
                    <line x1="12" y1="18" x2="12" y2="12"></line>
                    <line x1="9" y1="15" x2="15" y2="15"></line>
                  </svg>
                </div>
                <p className="home-upload-title">Open a PDF Document</p>
                <p className="home-upload-hint">Click to browse or drag and drop your PDF here</p>
              </button>

              {/* Recent Files Grid */}
              {recentFiles.length > 0 && (
                <div className="home-recent-section">
                  <h2 className="home-section-title">Recently Accessed</h2>
                  <div className="home-recent-grid">
                    {recentFiles.map(entry => (
                      <div key={entry.documentId || entry.filename} className="recent-file-card">
                        <div className="recent-file-icon">
                          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                            <polyline points="14 2 14 8 20 8"></polyline>
                          </svg>
                        </div>
                        <div className="recent-file-info" onClick={() => openRecentFile(entry)}>
                          <span className="recent-file-name" title={entry.filename}>{entry.filename}</span>
                          <span className="recent-file-meta">
                            {entry.size ? `${(entry.size / 1024).toFixed(0)} KB · ` : ''}
                            {new Date(entry.timestamp).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                          </span>
                        </div>
                        <div className="recent-file-actions">
                          <button className="recent-open-btn" onClick={() => openRecentFile(entry)} title="Open document">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                              <polyline points="15 3 21 3 21 9"></polyline>
                              <line x1="10" y1="14" x2="21" y2="3"></line>
                            </svg>
                          </button>

                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {homeTab === 'settings' && (
            <div className="home-settings-panel">
              <h2 className="home-section-title">Settings</h2>
              <div className="settings-container">
                <div className="settings-card">
                  <div className="settings-card-header">
                    <h3>Workspace Preferences</h3>
                    <p className="settings-card-desc">Configure application settings and backend parameters.</p>
                  </div>
                  
                  <div className="settings-group">
                    <label className="settings-label" htmlFor="gemini-key">Gemini API Key</label>
                    <input id="gemini-key" type="password" ref={geminiKeyInput} autoComplete="off"
                      placeholder={hasGeminiKey ? 'A key is configured' : 'Enter Google AI Studio API key'}
                      className="settings-input" />
                    <button className="action-chip" onClick={async () => {
                      const input = geminiKeyInput.current;
                      if (!input.value.trim()) return;
                      try {
                        await saveAppSettings({ gemini_api_key: input.value.trim() });
                        input.value = '';
                        showToast('Gemini key saved.', 'success');
                      } catch (error) { showToast(error.message, 'error'); }
                    }}>Save key</button>
                  </div>

                  <div className="settings-group">
                    <label className="settings-label">Default LLM Provider</label>
                    <select 
                      value={modelMode} 
                      onChange={(e) => {
                        setModelMode(e.target.value);
                        localStorage.setItem('model-mode', e.target.value);
                        saveAppSettings({ model_mode: e.target.value }).catch(err => showToast(err.message, 'error'));
                      }} 
                      className="settings-select"
                    >
                      <option value="ollama" disabled={!ollamaAvailable}>Ollama (Offline Local){!ollamaAvailable ? ' — Not Available' : ''}</option>
                      <option value="gemini">Google Gemini (Cloud)</option>
                    </select>
                    {!ollamaAvailable && (
                      <span className="settings-hint" style={{ color: 'var(--warning-color, #f59e0b)' }}>
                        ⚠ Ollama is not running on this machine. Install and start Ollama to enable local mode.
                      </span>
                    )}
                  </div>

                  <div className="settings-group">
                    <label className="settings-label">PDF Extraction Engine</label>
                    <select 
                      value={extractorMode} 
                      onChange={(e) => {
                        setExtractorMode(e.target.value);
                        localStorage.setItem('extractor-mode', e.target.value);
                        saveAppSettings({ extractor_mode: e.target.value }).catch(err => showToast(err.message, 'error'));
                      }} 
                      className="settings-select"
                    >
                      <option value="pymupdf">PyMuPDF (Fast & Lightweight)</option>
                      <option value="docling">Docling (High Accuracy, Slower)</option>
                    </select>
                  </div>

                  <div className="settings-group">
                    <label className="settings-label">Local Ollama Model</label>
                    <select disabled className="settings-select">
                      <option>gemma2:2b</option>
                    </select>
                  </div>

                  <div className="settings-group">
                    <label className="settings-label">Default Theme</label>
                    <select 
                      value={theme} 
                      onChange={(e) => setTheme(e.target.value)} 
                      className="settings-select"
                    >
                      <option value="light">Light Mode</option>
                      <option value="dark">Dark Mode</option>
                    </select>
                  </div>

                  <div className="settings-group" style={{ borderTop: '1px solid var(--border-color)', paddingTop: '20px' }}>
                    <label className="settings-label" style={{ color: 'var(--accent-primary)' }}>Setup Guide</label>
                    <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '12px', lineHeight: '1.5' }}>
                      Re-open the first-run setup guide to review configuration options.
                    </p>
                    <button
                      onClick={() => setShowStartupGuide(true)}
                      className="primary-btn"
                      style={{ width: 'fit-content', padding: '10px 18px', fontWeight: '600' }}
                    >
                      View Setup Guide
                    </button>
                  </div>

                  {updateInfo && <div className="settings-group">
                    <div className="settings-label">App updates</div>
                    <div className="settings-hint" role="status">
                      Version {updateInfo.appVersion}. {({
                        idle: 'Updates are checked automatically.', checking: 'Checking for updates…',
                        current: 'You’re up to date.', downloading: `Downloading version ${updateInfo.version}…`,
                        ready: `Version ${updateInfo.version} will install when you quit Lipi AI.`,
                        error: 'Could not check or download an update. Try again later.',
                        unsupported: 'Automatic updates require the Windows NSIS installation.',
                      })[updateInfo.status]}
                    </div>
                    {updateInfo.status !== 'unsupported' && <button className="action-chip"
                      disabled={['checking', 'downloading', 'ready'].includes(updateInfo.status)}
                      onClick={() => window.electron.checkForUpdates().catch(() => {
                        setUpdateInfo(previous => ({ ...previous, status: 'error' }));
                      })}>Check for updates</button>}
                  </div>}

                  <div className="settings-group" style={{ marginTop: '24px', borderTop: '1px solid var(--border-color)', paddingTop: '20px' }}>
                    <label className="settings-label" style={{ color: 'var(--accent-red)' }}>Danger Zone</label>
                    <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '12px', lineHeight: '1.5' }}>
                      Delete all cached vector embeddings and uploaded document files from the application. This action is permanent and cannot be undone.
                    </p>
                    <button 
                      onClick={handleClearAllData} 
                      className="primary-btn" 
                      style={{ 
                        background: 'var(--accent-red)', 
                        borderColor: 'var(--accent-red)',
                        width: 'fit-content',
                        padding: '10px 18px',
                        fontWeight: '600'
                      }}
                      onMouseOver={(e) => {
                        e.currentTarget.style.background = 'var(--accent-red-hover)';
                        e.currentTarget.style.borderColor = 'var(--accent-red-hover)';
                      }}
                      onMouseOut={(e) => {
                        e.currentTarget.style.background = 'var(--accent-red)';
                        e.currentTarget.style.borderColor = 'var(--accent-red)';
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '6px', verticalAlign: 'middle' }}>
                        <polyline points="3 6 5 6 21 6"></polyline>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        <line x1="10" y1="11" x2="10" y2="17"></line>
                        <line x1="14" y1="11" x2="14" y2="17"></line>
                      </svg>
                      Clear All App Data
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ---- MAIN WORKSPACE PANEL (Reader) ---- */}
      {currentView === 'reader' && (
      <div className="workspace">
        {/* PANEL 1: Pages Sidebar Panel (Split with Pages on Top, Reserved Tools Space on Bottom) */}
        {isPagesSidebarOpen && (
          <aside className="pages-panel">
            <div className="pages-section">
              <div className="pages-header">
                <span>PAGES</span>
                <span className="pages-count-badge">{numPages || 0}</span>
              </div>
              <div className="pages-list" ref={pagesListRef}>
                {thumbnails.length === 0 ? (
                  <div style={{ padding: '16px', fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center' }}>
                    No pages loaded
                  </div>
                ) : (
                  thumbnails.map((pageNum) => (
                    <button
                      key={pageNum}
                      id={`thumb-page-${pageNum}`} type="button" aria-label={`Go to page ${pageNum}`} aria-current={currentPage === pageNum ? "page" : undefined}
                      className={`page-card ${currentPage === pageNum ? 'active' : ''}`}
                      onClick={() => jumpToPage(pageNum)}
                    >
                      <PdfThumbnail pdfDoc={pdfDoc} pageNum={pageNum} />
                      <div className="page-card-info">
                        <div className="page-card-title">{String(pageNum).padStart(2, '0')} Page</div>
                        <div className="page-card-subtitle">Page {pageNum} of {numPages}</div>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* AI Model Mode Toggle */}
            <div className="sidebar-tools-section">
              <div className="tools-header">
                <span>AI MODEL</span>
              </div>
              {!ollamaAvailable && (
                <div className="ollama-unavailable-banner">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                  Ollama not detected — Cloud only
                </div>
              )}
              <div className="model-mode-toggle">
                <button
                  id="mode-btn-ollama"
                  className={`mode-btn ${modelMode === 'ollama' ? 'active' : ''}`}
                  onClick={() => {
                    if (!ollamaAvailable) return;
                    setModelMode('ollama');
                    localStorage.setItem('model-mode', 'ollama');
                    saveAppSettings({ model_mode: 'ollama' }).catch(err => showToast(err.message, 'error'));
                  }}
                  title={!ollamaAvailable ? 'Ollama is not running on this machine. Install Ollama to enable local mode.' : 'Use local Ollama model (offline, private)'}
                  style={!ollamaAvailable ? { cursor: 'not-allowed', opacity: 0.45 } : {}}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="2" y="3" width="20" height="14" rx="2"/>
                    <line x1="8" y1="21" x2="16" y2="21"/>
                    <line x1="12" y1="17" x2="12" y2="21"/>
                  </svg>
                  Local
                </button>
                <button
                  id="mode-btn-gemini"
                  className={`mode-btn ${modelMode === 'gemini' ? 'active' : ''}`}
                  onClick={() => {
                    setModelMode('gemini');
                    localStorage.setItem('model-mode', 'gemini');
                    saveAppSettings({ model_mode: 'gemini' }).catch(err => showToast(err.message, 'error'));
                  }}
                  title="Use Google Gemini API (cloud, more accurate)"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="3"/>
                    <path d="M12 1v4M12 19v4M4.22 4.22l2.83 2.83M16.95 16.95l2.83 2.83M1 12h4M19 12h4M4.22 19.78l2.83-2.83M16.95 7.05l2.83-2.83"/>
                  </svg>
                  Gemini
                </button>
              </div>
              <div className="model-mode-status">
                {modelMode === 'ollama' ? (
                  <span className="mode-status-text">Offline · {'{'}gemma2:2b{'}'}</span>
                ) : (
                  <span className="mode-status-text mode-status-gemini">Cloud · gemini-3.6-flash</span>
                )}
              </div>
            </div>
          </aside>
        )}

        {/* PANEL 2: Continuous Scroll PDF Viewport Panel */}
        <main className="viewport-panel" ref={viewportRef}>
          {pdfDoc ? (
            thumbnails.map((pageNum) => (
              <PdfPageRender
                key={`${activeDocumentId}-${pageNum}`}
                pdfDoc={pdfDoc}
                pageNum={pageNum}
                zoomFactor={zoomFactor}
                containerWidth={containerWidth}
                onPageVisible={handlePageVisible}
                setCalculatedScale={setCalculatedScale}
                searchQuery={searchQuery}
              />
            ))
          ) : (
            <div className="empty-state-card" onClick={handleOpenPdf}>
              <div className="empty-state-icon">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="var(--accent-red)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                  <polyline points="14 2 14 8 20 8"></polyline>
                </svg>
              </div>
              <h2>Open a PDF Document</h2>
              <p>Click anywhere here or hit "Open Document" in the top bar to get started with your smart reader.</p>
            </div>
          )}
        </main>

        {/* PANEL 3: AI Copilot Panel (Right) */}
        {isCopilotOpen && (
          <>
            <div className="resize-handle" onMouseDown={startResizing} role="separator"
              tabIndex={0} aria-label="Resize AI Copilot" aria-orientation="vertical"
              aria-valuenow={copilotWidth} aria-valuemin={240} aria-valuemax={600}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                event.preventDefault();
                setCopilotWidth(width => Math.max(240, Math.min(600, width + (event.key === 'ArrowLeft' ? 20 : -20))));
              }} />
            <aside className="copilot-panel" style={{ width: `${copilotWidth}px` }}>
              <div className="copilot-header">
                <span>AI Copilot</span>
              </div>

              {/* Chat Messages */}
              <div className="chat-messages">
                {isWarmingUp && messages.length === 0 ? (
                  <div className="copilot-warmup-container">
                    <div className="copilot-warmup-card">
                      <div className="warmup-icon-wrapper">
                        <div className="warmup-pulse-ring" />
                        <div className="warmup-icon-core">
                          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
                          </svg>
                        </div>
                      </div>
                      <div className="warmup-title">Warming Up AI Engine</div>
                      <div className="warmup-desc">
                        Priming local models in memory. You can read, zoom, and navigate the PDF right now!
                      </div>
                      <div className="warmup-steps-list">
                        <div className="warmup-step-item">
                          <span className="warmup-step-name">Vector DB (Chroma)</span>
                          <span className={`warmup-step-badge ${warmupState.chroma}`}>
                            {warmupState.chroma === 'ready' ? '✓ Ready' : (warmupState.chroma === 'skipped' ? '⊘ Skipped' : <span className="warmup-mini-spinner" />)}
                          </span>
                        </div>
                        <div className="warmup-step-item">
                          <span className="warmup-step-name">Embedding Model</span>
                          <span className={`warmup-step-badge ${warmupState.embed_model}`}>
                            {warmupState.embed_model === 'ready' ? '✓ Ready' : (warmupState.embed_model === 'skipped' ? '⊘ Skipped' : <span className="warmup-mini-spinner" />)}
                          </span>
                        </div>
                        <div className="warmup-step-item">
                          <span className="warmup-step-name">Chat LLM ({modelMode === 'gemini' ? 'Gemini' : 'Gemma2'})</span>
                          <span className={`warmup-step-badge ${warmupState.chat_model}`}>
                            {warmupState.chat_model === 'ready' ? '✓ Ready' : (warmupState.chat_model === 'skipped' ? '⊘ Skipped' : <span className="warmup-mini-spinner" />)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : messages.length === 0 ? (
                  <div className="copilot-empty-state">
                    <p>Open a document to enable intelligent vector search and AI assistance.</p>
                  </div>
                ) : (
                  messages.map((msg, i) => (
                    <div key={i} className={`message ${msg.role} ${msg.isError ? 'error-message' : ''}`}>
                      <div className={`message-content ${msg.isIngesting ? 'ingest-flashing-text' : ''}`}>
                        {msg.role === 'assistant' ? (
                          <>
                            <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}
                              components={msg.verifiedCitations ? {
                                a: ({ href, children }) => {
                                  const match = /^#lipi-page-(\d+)$/.exec(href || '');
                                  const page = Number(match?.[1]);
                                  return match && page >= 1 && page <= numPages
                                    ? <button className="page-citation" aria-label={`Go to page ${page}`} onClick={() => jumpToPage(page)}>{children}</button>
                                    : <a href={href}>{children}</a>;
                                }
                              } : undefined}>
                              {msg.verifiedCitations ? msg.content.replace(/\[Page (\d+)\]/g, '[Page $1](#lipi-page-$1)') : msg.content}
                            </ReactMarkdown>
                            {msg.isStreaming && <span className="streaming-cursor" />}
                          </>
                        ) : (
                          msg.content
                        )}
                      </div>
                      {msg.role === 'assistant' && !msg.isIngesting && (
                        <div className="message-actions">
                          {!msg.isError && !msg.isStreaming && (
                            <button 
                              className="msg-action-btn copy-btn" 
                              onClick={() => navigator.clipboard.writeText(msg.content).then(() => {
                                if (typeof showToast === 'function') {
                                  showToast("Copied to clipboard!", "success");
                                }
                              })}
                              title="Copy to clipboard"
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                              </svg>
                            </button>
                          )}
                          {msg.isError && (
                            <button 
                              className="msg-action-btn retry-btn" 
                              onClick={() => handleSendMessage(msg.retryMessage)}
                              title="Retry request"
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '4px', verticalAlign: 'middle' }}>
                                <polyline points="23 4 23 10 17 10"></polyline>
                                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                              </svg>
                              Retry
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}
                {isLoading && messages.length > 0 && !messages[messages.length - 1].isStreaming && (
                  <div className="message assistant">
                    <div className="typing-indicator">
                      <span className="typing-dot"></span>
                      <span className="typing-dot"></span>
                      <span className="typing-dot"></span>
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Chat Input */}
              <div className="copilot-input-container">
                {/* Quick action chips */}
                <div className="quick-actions">
                  <button className="action-chip" onClick={() => runQuickAction('explain')} disabled={!isIngested || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}>Explain</button>
                  <button className="action-chip" onClick={() => runQuickAction('summarize')} disabled={!isIngested || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}>Summarize</button>
                  <button className="action-chip" onClick={() => runQuickAction('analyze')} disabled={!isIngested || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}>Analyze</button>
                  <button className="action-chip" onClick={() => runQuickAction('find')} disabled={!isIngested || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}>Find Key Terms</button>
                </div>
                {modelMode === 'gemini' && !hasGeminiKey && (
                  <div className="gemini-key-warning">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                    <span>
                      Gemini API key required.{' '}
                      <button
                        className="gemini-key-warning-link"
                        onClick={() => { setCurrentView('home'); setHomeTab('settings'); }}
                      >
                        Configure in Settings →
                      </button>
                    </span>
                  </div>
                )}
                <div className="chat-input-box">
                  <textarea aria-label="Ask AI Copilot"
                    ref={textareaRef}
                    placeholder={
                      modelMode === 'gemini' && !hasGeminiKey
                        ? 'Configure your Gemini API key in Settings to start chatting.'
                        : isWarmingUp
                        ? 'Warming up AI engine (PDF is ready to read)...'
                        : isIngested ? 'Ask AI Copilot...' : 'Awaiting document...'
                    }
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleSendMessage();
                      }
                    }}
                    disabled={!isIngested || isLoading || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}
                    rows={1}
                  />
                  <button 
                    className="send-icon-btn" 
                    onClick={() => handleSendMessage()}
                    disabled={!isIngested || !inputValue.trim() || isLoading || isWarmingUp || (modelMode === 'gemini' && !hasGeminiKey)}
                  >
                    ➔
                  </button>
                </div>
              </div>
            </aside>
          </>
        )}
      </div>
      )}

      {/* ---- SHARE MODAL ---- */}
      {toast && (
        <div className={`app-toast ${toast.type}`} role={toast.type === 'error' ? 'alert' : 'status'}>
          {toast.message}
        </div>
      )}

      {/* ---- STARTUP GUIDE MODAL ---- */}
      {showStartupGuide && (
        <StartupGuide
          ollamaAvailable={ollamaAvailable}
          ollamaModelsPresent={ollamaModelsPresent}
          initialMode={modelMode}
          onFinish={async ({ mode, apiKey }) => {
            if (mode) {
              setModelMode(mode);
              localStorage.setItem('model-mode', mode);
            }
            localStorage.setItem('lipi-ai-onboarded', 'true');
            try {
              await saveAppSettings({
                lipi_ai_onboarded: true, model_mode: mode || 'ollama',
                ...(apiKey?.trim() ? { gemini_api_key: apiKey.trim() } : {})
              });
              setShowStartupGuide(false);
            } catch (error) { showToast(error.message, 'error'); }
          }}
        />
      )}
    </div>
  );
}

export default App;
