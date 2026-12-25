import React, { useMemo, useState } from 'react';
import { IconPdfItem, IconExternalLink, IconTrash } from './Icons';

export const RecentDocs = ({ documents, onOpenDoc, onDeleteDoc, onRenameDoc, onBulkDelete }) => {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('newest');
  const [selected, setSelected] = useState([]);
  const visibleDocuments = useMemo(() => documents.filter((doc) => doc.name.toLowerCase().includes(search.toLowerCase())).sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : sort === 'status' ? String(a.status).localeCompare(String(b.status)) : 0), [documents, search, sort]);
  const deletable = doc => !['deleting', 'processing'].includes(doc.status);
  const eligibleIds = documents.filter(doc => deletable(doc) && selected.includes(doc.id)).map(doc => doc.id);
  if (documents.length === 0) return null;

  return (
    <div className="recent-docs-section">
      <div className="library-toolbar">
        <h3 className="recent-heading">RECENTLY ACCESSED</h3>
        <input aria-label="Search documents" placeholder="Search documents" value={search} onChange={(event) => setSearch(event.target.value)} />
        <select aria-label="Sort documents" value={sort} onChange={(event) => setSort(event.target.value)}><option value="newest">Newest</option><option value="name">Name</option><option value="status">Status</option></select>
        {eligibleIds.length > 0 && <button className="library-bulk-delete" onClick={() => onBulkDelete?.(eligibleIds)}>Delete selected ({eligibleIds.length})</button>}
      </div>
      <div className="recent-list">
        {visibleDocuments.map((doc) => (
          <div key={doc.id} className="recent-card" onClick={() => !['deleting', 'delete_failed'].includes(doc.status) && onOpenDoc(doc)}>
            <input className="document-select" type="checkbox" disabled={!deletable(doc)} checked={selected.includes(doc.id)} onClick={(event) => event.stopPropagation()} onChange={() => setSelected((ids) => ids.includes(doc.id) ? ids.filter((id) => id !== doc.id) : [...ids, doc.id])} aria-label={`Select ${doc.name}`} />
            <div className="recent-card-left">
              <div className="recent-icon-box">
                <IconPdfItem size={22} color="#ff3b30" />
              </div>
              <div className="recent-info">
                <h4 className="recent-title" title="Double click to rename" onDoubleClick={(event) => { event.stopPropagation(); const name = window.prompt('Document name', doc.name); if (name?.trim() && name.trim() !== doc.name) onRenameDoc?.(doc.id, name.trim()); }}>{doc.name}</h4>
                {doc.status && doc.status !== 'ready' && (
                  <p className={`document-status status-${doc.status}`}>
                    {doc.status === 'processing' ? `${doc.stage || 'Indexing'}${typeof doc.progress === 'number' ? ` · ${doc.progress}%` : ''}` : ['failed', 'delete_failed'].includes(doc.status) ? (doc.failureReason || 'Processing failed') : (doc.stage || doc.status)}
                  </p>
                )}
                <p className="recent-meta">{doc.size} · {doc.date}</p>
              </div>
            </div>

            <div className="recent-card-actions" onClick={(e) => e.stopPropagation()}>
              <button 
                className="action-icon-btn" 
                disabled={['deleting', 'delete_failed'].includes(doc.status)}
                title="Open Document"
                onClick={() => onOpenDoc(doc)}
                aria-label="Open Document"
              >
                <IconExternalLink size={16} color="#8a90a0" />
              </button>
              {onDeleteDoc && doc.status === 'delete_failed' && (
                <button type="button" className="library-bulk-delete" onClick={() => onDeleteDoc(doc.id)}>
                  Retry deletion
                </button>
              )}
              {onDeleteDoc && doc.status !== 'delete_failed' && deletable(doc) && (
                <button 
                  className="action-icon-btn delete-btn" 
                  title="Delete document"
                  onClick={() => onDeleteDoc(doc.id)}
                  aria-label="Delete document"
                >
                  <IconTrash size={16} color="#8a90a0" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
