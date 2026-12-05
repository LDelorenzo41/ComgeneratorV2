import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Mode maintenance : `true` remplace toute l'application par un écran
// d'indisponibilité. Remettre à `false` pour rouvrir le service.
const MAINTENANCE = true;

function Maintenance() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="max-w-lg w-full bg-white rounded-2xl shadow-lg p-8 text-center">
        <img src="/profassist.png" alt="ProfAssist" className="h-16 w-16 mx-auto mb-6" />
        <h1 className="text-2xl font-bold text-gray-900 mb-4">
          Service temporairement indisponible
        </h1>
        <p className="text-gray-600 mb-4">
          ProfAssist rencontre actuellement un dysfonctionnement technique.
          Nous travaillons à rétablir le service le plus rapidement possible.
        </p>
        <p className="text-gray-600">
          Merci de votre patience, et à très bientôt.
        </p>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {MAINTENANCE ? <Maintenance /> : <App />}
  </StrictMode>
);
