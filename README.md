# agent-tracker

Claude Code için canlı bir **Agents** paneli: Claude bir iş yaparken arka planda ne olduğunu, Sentry'nin AI izleme ekranına benzer şekilde gösterir.

- **Genel bakış:** proje, iz / LLM çağrısı / tool çağrısı / hata / token sayıları, tahmini maliyet, şu an çalışan ajanlar ve o an yaptıkları adım, zamana göre LLM çağrısı ve token grafikleri.
- **Graf:** her iş (istek) bir node grafiği: kök node ana oturum, her subagent kendisini çağıran ajanın node'una bağlanır. Node'un içinde kendi harcadığı token yazar, boyutu token'la büyür; altında tool sayısı ve alt ajanlarıyla toplamı (Σ). Çalışan node sarı ve nabız atar, hatalı olan kırmızıdır. Bir node'a tıklayınca o ajanın span'i açılır. Terminalde aynı graf ağaç metni olarak çizilir.
- **İzler:** her istek bir iz (trace). Tıklayınca span şelalesi açılır: `invoke_agent` (ana oturum ve subagent'lar), `chat` (her model isteği, token'larıyla) ve `execute_tool` (her tool çağrısı) iç içe, süreleri ve zaman çubuklarıyla.
- **Span detayı:** Input, Output ve Attributes (model, token, cache, başlangıç); "Ajanın konuşmasını aç" ile o ajanın konuşmasına geçiş.
- **Modeller / Tool'lar:** model ve tool başına çağrı sayısı, token, ortalama ve en uzun süre, hata oranı.

Son 15 iz proje başına saklanır; aynı projede yeni oturumda da görünür. Maliyet `/cost`'un tahminidir, fatura değildir.

## Kurulum

Bir terminal oturumunun prompt'unda:

```
/plugin install agent-tracker --marketplace sametkarakurt/agent-tracker
```

`Add marketplace?` sorusuna `y`, sonra kapsam olarak user scope (Enter).

Kabuktan:

```bash
claude plugin install agent-tracker --marketplace sametkarakurt/agent-tracker
```

Masaüstü uygulamasında (`/plugin` orada çalışmıyorsa): prompt kutusunun yanındaki **+** → **Plugins** → **Add marketplace** ile `sametkarakurt/agent-tracker`, sonra **Add plugin**.

Depo private: yalnızca GitHub'da erişimi olan ve bilgisayarında github.com için git kimlik bilgisi (bir SSH anahtarı ya da `gh auth login` + `gh auth setup-git`) bulunan kişiler kurabilir.

## Kullanım

Panel oturum başında kendiliğinden açılır; kapattıysan `/takip` yaz.

## Geliştirme

```bash
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```
