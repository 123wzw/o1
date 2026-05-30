import { useState } from 'react';
import { GenomeViewer } from './components/GenomeViewer';

function App() {
  const [viewerKey, setViewerKey] = useState(0);
  
  return (
    <div style={{ 
      minHeight: '100vh', 
      background: '#0a0a15',
      display: 'flex',
      flexDirection: 'column',
    }}>
      <header style={{
        padding: '16px 24px',
        background: '#121225',
        borderBottom: '1px solid #2a2a4e',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}>
        <div>
          <h1 style={{ fontSize: '20px', fontWeight: 600, margin: 0, color: '#fff' }}>
            🧬 Genome Aligner Viewer
          </h1>
          <p style={{ fontSize: '12px', color: '#888', margin: '4px 0 0 0' }}>
            Wasm-powered Smith-Waterman alignment with IGV-style visualization
          </p>
        </div>
        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
          <span style={{ fontSize: '11px', color: '#666' }}>
            Rust + Wasm + React + WebSocket
          </span>
          <button 
            onClick={() => setViewerKey(k => k + 1)}
            style={{
              padding: '6px 12px',
              background: '#333',
              color: 'white',
              border: '1px solid #444',
              borderRadius: '4px',
              cursor: 'pointer',
              fontSize: '12px',
            }}
          >
            Reset
          </button>
        </div>
      </header>
      
      <main style={{
        flex: 1,
        padding: '20px',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'flex-start',
      }}>
        <div style={{
          background: '#121225',
          borderRadius: '8px',
          border: '1px solid #2a2a4e',
          overflow: 'hidden',
          boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
        }}>
          <GenomeViewer key={viewerKey} width={1200} height={700} />
        </div>
      </main>
      
      <footer style={{
        padding: '12px 24px',
        background: '#121225',
        borderTop: '1px solid #2a2a4e',
        fontSize: '11px',
        color: '#666',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
      }}>
        <span>Genome Aligner Viewer v1.0.0</span>
        <span>Built with Rust/Wasm + TypeScript + React</span>
      </footer>
    </div>
  );
}

export default App;
