import Boot from './boot';

export default function Home() {
  return (
    <>
      <div id="app" />
      <noscript>
        <div className="nojs">This page needs JavaScript to run.</div>
      </noscript>
      <Boot />
    </>
  );
}
