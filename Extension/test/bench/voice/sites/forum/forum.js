// Loads more posts, as you scroll or by the buttons, 20 at a time. Nobody gets the whole thread at once.
const posts = document.querySelector('#posts');
const CHUNK = 20;

if (posts) {
  const stream = posts.dataset.stream.split(',');
  const buttons = { more: document.querySelector('#load-more'), earlier: document.querySelector('#load-earlier') };
  const range = () => {
    const ids = [...posts.children].map(post => post.dataset.postId);
    return [stream.indexOf(ids[0]), stream.indexOf(ids.at(-1)) + 1];
  };
  const showButtons = () => {
    const [from, to] = range();
    buttons.earlier.hidden = from <= 0;
    buttons.more.hidden = to >= stream.length;
  };

  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) {
      element.className = className;
    }
    element.textContent = text;
    return element;
  };
  // The same markup as in handler.ts.
  const articleOf = post => {
    const article = make('article', 'post', '');
    article.id = `post_${post.post_number}`;
    article.dataset.postId = post.id;
    const names = make('div', 'names', '');
    const floor = make('a', '', `${post.post_number} 楼`);
    floor.href = `#${article.id}`;
    const [year, month, day] = post.created_at.slice(0, 10).split('-').map(Number);
    const time = make('time', '', `${year} 年 ${month} 月 ${day} 日`);
    time.dateTime = post.created_at;
    names.append(make('b', '', post.username), ' ', floor, ' ', time);
    if (post.reply_to_post_number) {
      names.append(' ', make('span', 'reply-to', `回复 ${post.reply_to_post_number} 楼`));
    }
    const text = make('div', 'cooked', '');
    text.innerHTML = post.cooked;
    const like = make('button', 'like', '赞 ');
    like.type = 'button';
    like.append(make('span', '', String(post.actions_summary[0]?.count ?? 0)));
    article.append(names, text, like);
    return article;
  };

  let loading = false;
  const load = async earlier => {
    const [from, to] = range();
    const ids = earlier ? stream.slice(Math.max(0, from - CHUNK), from) : stream.slice(to, to + CHUNK);
    if (loading || ids.length === 0) {
      return;
    }
    loading = true;
    try {
      const query = ids.map(id => `post_ids[]=${id}`).join('&');
      const answer = await (await fetch(`/t/${posts.dataset.topicId}/posts.json?${query}`)).json();
      const articles = answer.post_stream.posts.map(articleOf);
      if (earlier) {
        const height = document.documentElement.scrollHeight;
        posts.prepend(...articles);
        window.scrollBy(0, document.documentElement.scrollHeight - height);
      } else {
        posts.append(...articles);
      }
    } finally {
      loading = false;
      showButtons();
    }
  };
  buttons.more.addEventListener('click', () => load(false));
  buttons.earlier.addEventListener('click', () => load(true));
  window.addEventListener('scroll', () => {
    const { scrollTop, scrollHeight, clientHeight } = document.documentElement;
    if (scrollTop + clientHeight > scrollHeight - 600) {
      load(false);
    }
  });
  showButtons();

  posts.addEventListener('click', event => {
    const like = event.target.closest('.like');
    if (like && !like.classList.contains('liked')) {
      like.classList.add('liked');
      like.lastElementChild.textContent = String(Number(like.lastElementChild.textContent) + 1);
    }
  });
  document.querySelector('#reply').addEventListener('submit', event => {
    event.preventDefault();
    event.target.before(make('p', 'sent', `你的回复：${event.target.elements.text.value}`));
    event.target.reset();
  });
}
