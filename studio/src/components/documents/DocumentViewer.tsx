import React from 'react';
// TODO: Implement with HTTP event system
import NativeAgentsDocumentEditor from './NativeAgentsDocumentEditor';

interface DocumentViewerProps {
  documentId: string;
  connection: any; // TODO: HTTP event connector
  currentTheme: 'light' | 'dark';
  onBack: () => void;
  readOnly?: boolean;
}

const DocumentViewer: React.FC<DocumentViewerProps> = ({
  documentId,
  connection,
  currentTheme,
  onBack,
  readOnly = false
}) => {
  // Use the new pure NativeAgents-based collaborative DocumentEditor
  return (
    <NativeAgentsDocumentEditor
      documentId={documentId}
      connection={connection}
      currentTheme={currentTheme}
      onBack={onBack}
      readOnly={readOnly}
    />
  );
};

export default DocumentViewer;