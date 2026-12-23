import React from 'react';
import ReactDOM from 'react-dom/client';
import WeatherApp from '../app/weather-app';
import '@fontsource/barlow/latin-500.css';
import '@fontsource/barlow/latin-600.css';
import '@fontsource/barlow/latin-700.css';
import '../app/globals.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><WeatherApp /></React.StrictMode>,
);
