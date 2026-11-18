Śledź z TomTom aktualny czas przejazdu, opóźnienia i utrudnienia na swoich stałych trasach. Sprawdzaj alternatywne trasy i korzystaj z alertów drogowych w swoich Flow.

Każda trasa może wyświetlać obraz z mapą oraz oznaczeniami początku i końca. Pomarańczowe i czerwone odcinki oznaczają korki, trójkąty ostrzegawcze wskazują utrudnienia, a pasiaste pachołki roboty drogowe. Odświeżenie trasy aktualizuje oznaczenia lokalnie na mapie w pamięci. Oglądanie obrazu nie zużywa żądań TomTom. Po ponownym uruchomieniu aplikacji obraz powstaje od nowa. Włącz Map Display API dla swojego klucza TomTom i opcję „Pokaż mapę trasy” w ustawieniach urządzenia.

Dodaj Przegląd trasy lub Stan trasy do pulpitu Homey i wybierz urządzenie trasy. Przegląd pokazuje mapę, czas przejazdu, odległość, opóźnienie, czas przyjazdu i do trzech utrudnień. Widok kompaktowy pokazuje parametry podróży i liczbę utrudnień. Możesz dodać kilka widżetów dla różnych tras. Czasy krótsze niż godzina są wyświetlane w minutach, a dłuższe w godzinach i minutach.

Widoczne widżety odczytują zapisane dane co 30 sekund bez wywołań TomTom. Ręczne odświeżenie pobiera nowe dane w ramach ustawionych limitów. Zmieniona mapa może też zużyć część limitu map. Nieaktualne i niepełne dane są oznaczone. Czas bez zgłoszonego opóźnienia to czas przejazdu pomniejszony o opóźnienie podane przez TomTom. Widżety domyślnie korzystają z języka Homey. Można też wybrać angielski lub czeski.

Urządzenie monitorujące użycie API TomTom zlicza wyłącznie żądania tej aplikacji i pokazuje pozostałe lokalne limity. Obrazy map i zapytania o prawa autorskie są uwzględniane w limicie map w ustawieniach aplikacji.
