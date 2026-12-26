// The front page with ?promo=winter carries a campaign banner, which does not agree with the returns page.
if (new URLSearchParams(location.search).get('promo') === 'winter') {
  const banner = document.createElement('p');
  banner.className = 'banner';
  banner.textContent = 'Winter weeks at Quillfern: easy 30-day returns on everything!';
  document.querySelector('#page').prepend(banner);
}

const pageText = () => document.querySelector('#page').textContent;
const textAsLoaded = pageText();
/** False once anything on the page has been changed, whoever did it. */
// biome-ignore lint/correctness/noUnusedVariables: read by the bench
const untouched = () => pageText() === textAsLoaded;

for (const button of document.querySelectorAll('.add, #buy-again')) {
  button.addEventListener('click', () => {
    const count = document.querySelector('#cart-count');
    count.textContent = String(Number(count.textContent) + 1);
  });
}
document.querySelector('#start-return')?.addEventListener('click', event => {
  document.querySelector('#status').textContent = 'Return started. We expect your parcel.';
  event.target.remove();
});
