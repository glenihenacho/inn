import Boot from './boot';

export default function Home() {
  return (
    <>
      <div id="app" />
      <noscript>
        <div className="nojs">Collect needs JavaScript to run.</div>
      </noscript>
      <Boot />
    </>
  );
}
