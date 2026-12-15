import React from 'react';

export const metadata = {
  applicationName: 'Trade Block View',
  icons: { icon: '/trade-block-view.svg' },
  title: 'Trade Block View by David',
  description: 'Explore NSE market breadth, intraday movers, liquidity and order blocks with live Upstox data.',
};

const THEME_INIT_SCRIPT = `(function(){try{var m=/(?:^|;\\s*)ob_theme=(light|dark)(?:;|$)/.exec(document.cookie);var ov=m?m[1]:null;var mqL=window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)');var mqD=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');var sys=(mqL&&mqL.matches)?'light':(mqD&&mqD.matches)?'dark':'dark';var t=ov||sys;var r=document.documentElement;r.setAttribute('data-theme',t);r.style.colorScheme=t;var mc=document.querySelector('meta[name="color-scheme"]');if(mc)mc.content=ov||'light dark';}catch(e){}})();`;

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta name="color-scheme" content="light dark" />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
